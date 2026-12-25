//! Script is the normal execution goal. Only top-level await needs lowering:
//! a Module itself would discard the final expression and isolate its names.

use std::fmt::Write;

use jillclimb::{Kind, Node};

use crate::wire::Failure;

fn needs_await(nodes: &[Node]) -> bool {
    // The syntax tree is postorder. Skip complete function subtrees, including
    // awaits inside async methods, generators and arrows.
    let mut end = nodes.len();
    while end != 0 {
        end -= 1;
        let node = nodes[end];
        if node.kind.is_function() {
            end = node.subtree_start as usize;
        } else if matches!(node.kind, Kind::Await | Kind::ForAwaitOf | Kind::AwaitUsing) {
            return true;
        }
    }
    false
}

fn declared_here(nodes: &[Node], name: &Node, statement: usize) -> bool {
    if name.kind != Kind::BindingIdentifier {
        return false;
    }
    let mut parent = name.parent;
    while let Some(id) = parent {
        if id.index() == statement {
            return true;
        }
        let node = &nodes[id.index()];
        // Do not publish names introduced inside an initializer, including
        // parameters of a top-level function declaration.
        if !matches!(node.kind, Kind::Binding | Kind::ArrayBinding | Kind::ObjectBinding
            | Kind::Property | Kind::Shorthand | Kind::DefaultValue | Kind::Rest) {
            return false;
        }
        parent = node.parent;
    }
    false
}

fn invalid_tree() -> Failure {
    Failure::protocol("invalid jillclimb syntax span")
}

/// The caller parses the *original* source with the Module goal, rejecting
/// top-level return before introducing any function body. No source is run
/// during this step. The generated function receives only a global publisher.
pub fn lower(source: &str, nodes: &[Node]) -> Result<Option<String>, Failure> {
    if !needs_await(nodes) {
        return Ok(None);
    }
    let mut publish = String::from("__jcPublish");
    while source.contains(&publish) {
        publish.push('_');
    }
    let mut result = format!("(async ({publish}) => {{\n");
    let mut cursor = 0;
    let mut child = nodes.last().ok_or_else(invalid_tree)?.first_child;
    while let Some(id) = child {
        let stmt = &nodes[id.index()];
        child = stmt.next;
        if child.is_none() && stmt.kind == Kind::ExpressionStatement {
            let expression = &nodes[stmt.first_child.ok_or_else(invalid_tree)?.index()];
            result.push_str(source.get(cursor..stmt.span.start as usize).ok_or_else(invalid_tree)?);
            result.push_str("\n;return (");
            result.push_str(expression.span.text(source).ok_or_else(invalid_tree)?);
            result.push_str("\n);");
            cursor = source.len();
        } else if matches!(stmt.kind, Kind::Var | Kind::Let | Kind::Const | Kind::ClassDeclaration
            | Kind::FunctionDeclaration | Kind::GeneratorDeclaration | Kind::AsyncFunctionDeclaration
            | Kind::AsyncGeneratorDeclaration) {
            let end = stmt.span.end as usize;
            result.push_str(source.get(cursor..end).ok_or_else(invalid_tree)?);
            cursor = end;
            for name in &nodes[stmt.subtree_start as usize..id.index()] {
                if !declared_here(nodes, name, id.index()) {
                    continue;
                }
                // Only a parser-verified binding token can enter either
                // position. Identifier escapes also decode in the JS string.
                let key = name.token.text(source).ok_or_else(invalid_tree)?;
                write!(result, "\n;{publish}('{key}',()=>{key}").unwrap();
                if stmt.kind != Kind::Const {
                    write!(result, ",({publish}V)=>{{{key}={publish}V}}").unwrap();
                }
                result.push_str(");\n");
            }
        }
    }
    result.push_str(source.get(cursor..).ok_or_else(invalid_tree)?);
    result.push_str("\n})");
    Ok(Some(result))
}
