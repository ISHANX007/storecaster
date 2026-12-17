// Minimal protobuf decoder, enough to read the AndroidManifest.xml inside an Android App Bundle.
// In an .aab the manifest is stored in aapt2's protobuf format (Resources.proto, message XmlNode).

export function readVarint(buf, p) {
  let result = 0n;
  let shift = 0n;
  for (;;) {
    if (p >= buf.length) throw new Error('truncated varint');
    const b = buf[p];
    p += 1;
    result |= BigInt(b & 0x7f) << shift;
    if (!(b & 0x80)) break;
    shift += 7n;
    if (shift > 70n) throw new Error('varint too long');
  }
  return [result, p];
}

/** Decode one message into a list of { field, wire, value } (value: BigInt | Buffer | number). */
export function decodeFields(buf) {
  const fields = [];
  let p = 0;
  while (p < buf.length) {
    const [key, q] = readVarint(buf, p);
    p = q;
    const field = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (wire === 0) {
      const [v, r] = readVarint(buf, p);
      p = r;
      fields.push({ field, wire, value: v });
    } else if (wire === 2) {
      const [len, r] = readVarint(buf, p);
      p = r;
      const end = p + Number(len);
      if (end > buf.length) throw new Error('truncated length-delimited field');
      fields.push({ field, wire, value: buf.subarray(p, end) });
      p = end;
    } else if (wire === 5) {
      fields.push({ field, wire, value: buf.readUInt32LE(p) });
      p += 4;
    } else if (wire === 1) {
      fields.push({ field, wire, value: buf.readBigUInt64LE(p) });
      p += 8;
    } else {
      throw new Error(`unsupported protobuf wire type ${wire}`);
    }
  }
  return fields;
}

const str = (v) => (Buffer.isBuffer(v) ? v.toString('utf8') : '');
const int32 = (big) => Number(BigInt.asIntN(32, big));

// Primitive (Resources.proto): int_decimal_value = 6, int_hexadecimal_value = 7, boolean_value = 8
function decodePrimitive(buf) {
  for (const f of decodeFields(buf)) {
    if (f.field === 6 || f.field === 7) return int32(f.value);
    if (f.field === 8) return f.value !== 0n;
  }
  return undefined;
}

// Item: ref = 1, str = 2, raw_str = 3, prim = 7
function decodeItem(buf) {
  for (const f of decodeFields(buf)) {
    if (f.field === 7) return decodePrimitive(f.value);
    if (f.field === 2 || f.field === 3) {
      const inner = decodeFields(f.value).find((g) => g.field === 1);
      return inner ? str(inner.value) : '';
    }
    if (f.field === 1) {
      const id = decodeFields(f.value).find((g) => g.field === 2);
      return id ? `@0x${Number(id.value).toString(16).padStart(8, '0')}` : '@ref';
    }
  }
  return undefined;
}

// XmlAttribute: namespace_uri = 1, name = 2, value = 3, resource_id = 5, compiled_item = 6
function decodeAttribute(buf) {
  let name = '';
  let value;
  let compiled;
  for (const f of decodeFields(buf)) {
    if (f.field === 2) name = str(f.value);
    else if (f.field === 3) value = str(f.value);
    else if (f.field === 6) compiled = decodeItem(f.value);
  }
  // Prefer the compiled value for numbers and booleans, the source string otherwise.
  if (typeof compiled === 'number' || typeof compiled === 'boolean') return [name, compiled];
  return [name, value !== undefined && value !== '' ? value : compiled];
}

// XmlElement: name = 3, attribute = 4, child = 5
function decodeElement(buf) {
  const node = { name: '', attrs: {}, children: [] };
  for (const f of decodeFields(buf)) {
    if (f.field === 3) node.name = str(f.value);
    else if (f.field === 4) {
      const [k, v] = decodeAttribute(f.value);
      node.attrs[k] = v;
    } else if (f.field === 5) {
      const child = decodeNode(f.value);
      if (child) node.children.push(child);
    }
  }
  return node;
}

// XmlNode: element = 1, text = 2
function decodeNode(buf) {
  for (const f of decodeFields(buf)) if (f.field === 1) return decodeElement(f.value);
  return null;
}

/** Parse a proto XmlNode (bundle manifest) into { name, attrs, children }. */
export function parseProtoXml(buf) {
  const node = decodeNode(buf);
  if (!node) throw new Error('not a protobuf XML document');
  return node;
}
