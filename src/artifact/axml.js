// Parser for Android binary XML (the AndroidManifest.xml inside an APK).
// Format reference: frameworks/base/libs/androidfw/include/androidfw/ResourceTypes.h

const RES_STRING_POOL = 0x0001;
const RES_XML = 0x0003;
const RES_XML_RESOURCE_MAP = 0x0180;
const RES_XML_START_ELEMENT = 0x0102;
const RES_XML_END_ELEMENT = 0x0103;

const UTF8_FLAG = 1 << 8;

// Well-known android: attribute resource ids, used when attribute names are obfuscated.
export const ATTR_IDS = {
  0x01010003: 'name',
  0x01010001: 'label',
  0x0101021b: 'versionCode',
  0x0101021c: 'versionName',
  0x0101020c: 'minSdkVersion',
  0x01010270: 'targetSdkVersion',
  0x01010271: 'maxSdkVersion',
  0x0101000c: 'debuggable',
  0x01010572: 'compileSdkVersion',
};

const TYPE_REFERENCE = 0x01;
const TYPE_STRING = 0x03;
const TYPE_FLOAT = 0x04;
const TYPE_INT_DEC = 0x10;
const TYPE_INT_HEX = 0x11;
const TYPE_INT_BOOLEAN = 0x12;

function readLength8(buf, p) {
  const b0 = buf[p];
  if (b0 & 0x80) return [((b0 & 0x7f) << 8) | buf[p + 1], 2];
  return [b0, 1];
}

function readLength16(buf, p) {
  const l0 = buf.readUInt16LE(p);
  if (l0 & 0x8000) return [((l0 & 0x7fff) << 16) | buf.readUInt16LE(p + 2), 4];
  return [l0, 2];
}

export function parseStringPool(buf, start) {
  const headerSize = buf.readUInt16LE(start + 2);
  const count = buf.readUInt32LE(start + 8);
  const flags = buf.readUInt32LE(start + 16);
  const stringsStart = buf.readUInt32LE(start + 20);
  const utf8 = (flags & UTF8_FLAG) !== 0;
  const strings = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const offset = buf.readUInt32LE(start + headerSize + i * 4);
    let p = start + stringsStart + offset;
    if (utf8) {
      const [, a] = readLength8(buf, p); // length in UTF-16 units (unused)
      p += a;
      const [byteLen, b] = readLength8(buf, p);
      p += b;
      strings[i] = buf.toString('utf8', p, p + byteLen);
    } else {
      const [charLen, a] = readLength16(buf, p);
      p += a;
      strings[i] = buf.toString('utf16le', p, p + charLen * 2);
    }
  }
  return strings;
}

function typedValue(dataType, data, raw, strings) {
  switch (dataType) {
    case TYPE_STRING:
      return strings[data] ?? raw;
    case TYPE_INT_DEC:
      return data | 0;
    case TYPE_INT_HEX:
      return `0x${(data >>> 0).toString(16)}`;
    case TYPE_INT_BOOLEAN:
      return data !== 0;
    case TYPE_REFERENCE:
      return `@0x${(data >>> 0).toString(16).padStart(8, '0')}`;
    case TYPE_FLOAT: {
      const b = Buffer.alloc(4);
      b.writeUInt32LE(data >>> 0);
      return b.readFloatLE(0);
    }
    default:
      return raw ?? data;
  }
}

/**
 * Parse binary XML into { name, attrs, children } nodes.
 * @param {Buffer} buf
 */
export function parseAxml(buf) {
  if (buf.length < 8 || buf.readUInt16LE(0) !== RES_XML) throw new Error('not an Android binary XML file');
  const total = Math.min(buf.readUInt32LE(4), buf.length);
  let p = buf.readUInt16LE(2);
  let strings = [];
  let resourceIds = [];
  const root = { name: '#document', attrs: {}, children: [] };
  const stack = [root];
  while (p + 8 <= total) {
    const type = buf.readUInt16LE(p);
    const headerSize = buf.readUInt16LE(p + 2);
    const size = buf.readUInt32LE(p + 4);
    if (size < 8 || p + size > total) break;
    if (type === RES_STRING_POOL) {
      strings = parseStringPool(buf, p);
    } else if (type === RES_XML_RESOURCE_MAP) {
      const n = (size - headerSize) / 4;
      resourceIds = [];
      for (let i = 0; i < n; i += 1) resourceIds.push(buf.readUInt32LE(p + headerSize + i * 4));
    } else if (type === RES_XML_START_ELEMENT) {
      const ext = p + headerSize;
      const nameIdx = buf.readUInt32LE(ext + 4);
      const attrStart = buf.readUInt16LE(ext + 8);
      const attrSize = buf.readUInt16LE(ext + 10);
      const attrCount = buf.readUInt16LE(ext + 12);
      const node = { name: strings[nameIdx] ?? '', attrs: {}, children: [] };
      for (let i = 0; i < attrCount; i += 1) {
        const a = ext + attrStart + i * attrSize;
        const attrNameIdx = buf.readUInt32LE(a + 4);
        const rawIdx = buf.readInt32LE(a + 8);
        const dataType = buf[a + 15];
        const data = buf.readUInt32LE(a + 16);
        const resId = resourceIds[attrNameIdx];
        // Prefer the resource id: release builds often strip or rename attribute names.
        const attrName = (resId && ATTR_IDS[resId]) || strings[attrNameIdx] || `attr${i}`;
        const raw = rawIdx >= 0 ? strings[rawIdx] : undefined;
        node.attrs[attrName] = typedValue(dataType, data, raw, strings);
      }
      stack[stack.length - 1].children.push(node);
      stack.push(node);
    } else if (type === RES_XML_END_ELEMENT) {
      if (stack.length > 1) stack.pop();
    }
    p += size;
  }
  return root.children[0] || root;
}
