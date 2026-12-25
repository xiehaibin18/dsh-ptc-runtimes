//! Only the supervisor reads or writes the transport. Guest code sees JSON data
//! and promises, never a stream or an operation that accepts an entire frame.

use std::io::{self, BufRead, Read, Write};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const MAX_LINE: u64 = 64 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub run: u64,
    pub code: String,
    pub discard: bool,
    pub initializing: bool,
    pub bindings: Vec<Binding>,
    pub timeout_ms: Option<f64>,
    pub options: Options,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Binding {
    pub global: String,
    pub functions: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_class: Option<ErrorClass>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorClass {
    name: String,
    member_name_property: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Options {
    pub fuel: Option<usize>,
    pub refill: Option<usize>,
    pub max_fuel: Option<usize>,
    pub memory_bytes: Option<usize>,
    #[serde(default)]
    pub trim: bool,
    pub max_output_bytes: usize,
}

#[derive(Deserialize)]
pub struct Reply {
    pub run: u64,
    pub id: u64,
    pub ok: bool,
    pub message: Option<String>,
    pub image: Option<String>,
    pub projection: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct Failure {
    pub kind: &'static str,
    pub message: String,
}

impl Failure {
    pub fn new(kind: &'static str, message: impl Into<String>) -> Self {
        Self { kind, message: message.into() }
    }

    pub fn protocol(message: impl Into<String>) -> Self {
        Self::new("protocol", message)
    }

    pub fn exception(message: impl Into<String>) -> Self {
        Self::new("exception", message)
    }

    pub fn invalid() -> Self {
        Self::new("invalid-output", "program completion must be lossless JSON")
    }

    pub fn timeout(resource: &str) -> Self {
        Self::new("timeout", format!("jillclimb {resource} budget exhausted"))
    }

    pub fn terminal(&self) -> bool {
        matches!(self.kind, "protocol" | "timeout" | "worker-exit")
    }
}

#[derive(Serialize)]
pub struct Stats {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fuel: Option<usize>,
    pub refills: usize,
}

fn read(input: &mut impl BufRead) -> io::Result<Option<(Value, String)>> {
    let mut line = String::new();
    if input.take(MAX_LINE + 1).read_line(&mut line)? == 0 {
        return Ok(None);
    }
    if !line.ends_with('\n') || line.len() as u64 > MAX_LINE {
        return Err(io::Error::other("oversized or incomplete protocol frame"));
    }
    line.pop();
    Ok(Some((serde_json::from_str(&line)?, line)))
}

pub fn next_run(input: &mut impl BufRead) -> io::Result<Option<Run>> {
    while let Some((value, _)) = read(input)? {
        match value["type"].as_str() {
            Some("run") => return Ok(Some(serde_json::from_value(value)?)),
            Some("reply") => continue, // Late after a run finished or failed.
            _ => return Err(io::Error::other("expected run frame")),
        }
    }
    Ok(None)
}

// The host snapshot admits leaves at depth 96, including empty containers.
// Keep the stricter guest snapshot contract on the already parsed frame,
// without detaching and walking the whole tree again in guest JavaScript.
fn projection_is_lossless(value: &Value, depth: usize) -> bool {
    match value {
        Value::Array(items) => depth < 96 && items.iter().all(|v| projection_is_lossless(v, depth + 1)),
        Value::Object(fields) => depth < 96 && fields.values().all(|v| projection_is_lossless(v, depth + 1)),
        Value::Number(n) => n.as_f64().is_some_and(|x| x.is_finite() && !(x == 0.0 && x.is_sign_negative())),
        _ => true,
    }
}

pub fn reply(input: &mut impl BufRead, run: u64) -> Result<(Reply, String), Failure> {
    loop {
        let (value, line) = read(input)
            .map_err(|_| Failure::protocol("invalid host frame"))?
            .ok_or_else(|| Failure::protocol("host disconnected during call"))?;
        if value["type"] != "reply" {
            return Err(Failure::protocol("expected reply frame"));
        }
        let has_value = value.get("value").is_some();
        let invalid_projection = value["projection"].is_string() && !projection_is_lossless(&value["value"], 0);
        let mut reply: Reply = serde_json::from_value(value)
            .map_err(|_| Failure::protocol("malformed host reply"))?;
        if reply.run != run {
            continue;
        }
        let valid = if reply.ok {
            reply.message.is_none() && (has_value || reply.image.is_some())
                && !(reply.image.is_some() && reply.projection.is_some())
        } else {
            reply.message.is_some() && reply.image.is_none() && reply.projection.is_none()
        };
        if !valid {
            return Err(Failure::protocol("inconsistent host reply"));
        }
        if invalid_projection {
            // Same catchable tool rejection as the strict guest encoder, before delivery.
            reply.ok = false;
            reply.projection = None;
            reply.message = Some("projection requires lossless JSON".into());
        }
        // Preserve key order and exact JS number spellings, including values
        // outside the integer range of Rust's JSON DOM.
        return Ok((reply, line));
    }
}

/// A single validated value produced by the private guest encoder. Only this
/// type can be appended verbatim, and only in an args or value slot.
pub struct Json(String);

impl Json {
    pub fn checked(text: String) -> Option<Self> {
        if text.contains(['\r', '\n']) || serde_json::from_str::<Value>(&text).is_err() {
            return None;
        }
        Some(Self(text))
    }

    pub fn len(&self) -> usize {
        self.0.len()
    }
}

fn write(header: Value, payload: Option<(&str, &Json)>) -> io::Result<()> {
    let mut line = serde_json::to_string(&header)?;
    if let Some((key, data)) = payload {
        line.pop(); // The header is always an object constructed below.
        line.push_str(key);
        line.push_str(&data.0);
        line.push('}');
    }
    line.push('\n');
    if line.len() as u64 > MAX_LINE {
        return Err(io::Error::other("outgoing frame exceeds limit"));
    }
    let mut out = io::stdout().lock();
    out.write_all(line.as_bytes())?;
    out.flush()
}

pub fn call(run: u64, id: u64, global: &str, name: &str, args: &Json) -> io::Result<()> {
    write(
        json!({"type":"call", "run":run, "id":id, "global":global, "name":name}),
        Some((",\"args\":", args)),
    )
}

pub fn output(run: u64, image: bool, value: &str) -> io::Result<()> {
    let mut header = json!({"type":"output", "run":run});
    header[if image { "image" } else { "text" }] = Value::String(value.to_owned());
    write(header, None)
}

pub fn done(run: u64, result: Result<Option<Json>, Failure>, stats: Stats) -> io::Result<()> {
    let mut header = json!({"type":"done", "run":run, "stats":stats});
    match result {
        Ok(Some(value)) => write(header, Some((",\"value\":", &value))),
        Ok(None) => write(header, None),
        Err(error) => {
            header["error"] = json!(error);
            write(header, None)
        }
    }
}
