// Installed once, before any user source. Rust retains only the returned
// controller; the raw services are not globals while a program is running.
(() => {
  'use strict'
  const root = globalThis
  const request = root.__ptcCall
  const output = root.__ptcOutput
  delete root.__ptcCall
  delete root.__ptcOutput

  const { create, defineProperty, freeze, getOwnPropertyDescriptor, getPrototypeOf,
    hasOwn, is, setPrototypeOf } = Object
  const { ownKeys, apply } = Reflect
  const plain = Object.prototype
  const array = Array.prototype
  const arrayCheck = Array.isArray
  const finite = Number.isFinite
  const wellFormed = String.prototype.isWellFormed
  const BaseError = Error
  const text = String
  const { parse, stringify } = JSON
  const images = new WeakMap()
  const projections = new WeakMap()
  const getImage = images.get.bind(images)
  const putImage = images.set.bind(images)
  const getProjection = projections.get.bind(projections)
  const putProjection = projections.set.bind(projections)

  // Detach before stringifying. In particular, JSON.stringify alone would
  // call user toJSON hooks, ignore symbols and collapse holes/NaN to null.
  // Leave room for the transport envelope under serde_json's depth bound.
  function snapshot(value, ancestors, depth, nested) {
    if (value === null || typeof value === 'boolean') return value
    if (typeof value === 'string' && apply(wellFormed, value, [])) return value
    if (finite(value) && !is(value, -0)) return value
    if (typeof value !== 'object' || depth >= 96) throw null
    const image = getImage(value)
    if (image !== undefined) {
      if (!nested) throw null
      nested[nested.count++] = image
      return '[Image]'
    }
    for (let i = 0; i < depth; i++) if (ancestors[i] === value) throw null
    ancestors[depth] = value
    const list = arrayCheck(value)
    const proto = getPrototypeOf(value)
    if (list ? proto !== array : proto !== plain && proto !== null) throw null
    const keys = ownKeys(value)
    const length = list ? value.length : keys.length
    if (list && length + 1 !== keys.length) throw null
    const copy = list ? setPrototypeOf([], null) : create(null)
    for (let i = 0; i < length; i++) {
      const key = list ? text(i) : keys[i]
      if (typeof key !== 'string' || !apply(wellFormed, key, [])) throw null
      const field = getOwnPropertyDescriptor(value, key)
      if (!field || !field.enumerable || !hasOwn(field, 'value')) throw null
      copy[key] = snapshot(field.value, ancestors, depth + 1, nested)
    }
    return copy
  }

  function encode(value, nested) {
    return stringify(snapshot(value, create(null), 0, nested))
  }

  // Only for a fresh, host-validated JSON.parse result, before guest code sees it.
  // Own JSON fields cannot be callable. Inherited toJSON (including a getter)
  // must never run, even when a previous turn changed an intrinsic prototype.
  function projectionBaseline(value) {
    if (getPrototypeOf(plain) !== null || getPrototypeOf(array) !== plain ||
        hasOwn(plain, 'toJSON') || hasOwn(array, 'toJSON')) return encode(value)
    return stringify(value)
  }

  function inspect(...values) {
    let line
    function flush() {
      if (line !== undefined) output(false, line + '\n')
      line = undefined
    }
    if (values.length === 0) output(false, '\n')
    for (let i = 0; i < values.length; i++) {
      const value = values[i]
      const image = getImage(value)
      if (image !== undefined) {
        flush()
        output(true, image)
        continue
      }
      const nested = { __proto__: null, count: 0 }
      let rendered
      if (value !== null && typeof value === 'object') {
        try {
          rendered = encode(value, nested)
        } catch {
          rendered = '[non-JSON object]'
        }
        const projection = getProjection(value)
        if (projection && !nested.count && rendered === projection.json) {
          flush()
          const s = projection.text
          if (s.length) output(false, s[s.length - 1] === '\n' ? s : s + '\n')
          continue
        }
      } else {
        rendered = text(value)
      }
      line = line === undefined ? rendered : line + ' ' + rendered
      if (nested.count) {
        flush()
        for (let n = 0; n < nested.count; n++) output(true, nested[n])
      }
    }
    flush()
  }

  function field(object, key, value) {
    defineProperty(object, key, { __proto__: null, value, configurable: true, enumerable: true })
  }

  function errorType(spec) {
    const Type = class extends BaseError {
      constructor(member, message) {
        super(message)
        field(this, 'name', spec.name)
        field(this, spec.memberNameProperty, member)
      }
    }
    field(Type, 'name', spec.name)
    return Type
  }

  let classes = create(null)
  let installed = create(null)

  function method(global, name, originalType) {
    return async (args) => {
      // A saved method captures names, never a host implementation. Rust
      // separately checks those names against this run's supervisor list.
      const Type = hasOwn(classes, global) ? classes[global] : originalType
      const failure = message => Type ? new Type(name, message) : new BaseError(message)
      let data
      try { data = encode(args) } catch { throw failure('binding arguments must be lossless JSON') }
      let reply
      try {
        reply = parse(await request(global, name, data))
      } catch (reason) {
        if (typeof reason === 'string') throw failure(reason)
        if (reason === null) throw failure('binding arguments must be lossless JSON')
        throw failure('binding unavailable: ' + global + '.' + name)
      }
      if (hasOwn(reply, 'image')) {
        const handle = freeze(create(null))
        putImage(handle, reply.image)
        return handle
      }
      const value = reply.value
      if (hasOwn(reply, 'projection')) {
        if (value === null || typeof value !== 'object') throw failure('projection requires an object or array')
        try { putProjection(value, { json: projectionBaseline(value), text: reply.projection }) }
        catch { throw failure('projection requires lossless JSON') }
      }
      return value
    }
  }

  function install(key, value) {
    field(root, key, value)
    installed[key] = true
  }

  function rebind(bindings) {
    const old = ownKeys(installed)
    for (let i = 0; i < old.length; i++) delete root[old[i]]
    classes = create(null)
    installed = create(null)
    install('inspect', inspect)
    install('console', freeze({ __proto__: null, log: inspect, warn: inspect, error: inspect }))
    for (let i = 0; i < bindings.length; i++) {
      const spec = bindings[i]
      const global = spec.global
      const Type = hasOwn(spec, 'errorClass') ? errorType(spec.errorClass) : undefined
      if (Type) install(spec.errorClass.name, Type)
      classes[global] = Type
      const namespace = create(null)
      for (let j = 0; j < spec.functions.length; j++) {
        const name = spec.functions[j]
        field(namespace, name, method(global, name, Type))
      }
      install(global, freeze(namespace))
    }
  }

  // Top-level await uses an async function. Publish live bindings, not
  // snapshots of their values, so mutations and closures stay connected.
  const reserved = create(null)
  for (const key of ownKeys(root)) reserved[key] = true
  function publish(key, get, set) {
    if (reserved[key] || installed[key]) throw new BaseError('Reserved global: ' + key)
    defineProperty(root, key, { __proto__: null, configurable: true, get, set })
  }

  return (operation, value) => {
    if (operation === 0) return rebind(value)
    if (operation === 1) return encode(value)
    if (operation === 2) return publish
    throw null
  }
})()
