// Draco-compresses the geometry of a GLB: node tools/glb-draco.cjs in.glb out.glb
// Every triangle primitive not yet compressed gets KHR_draco_mesh_compression (positions 14 bit, normals 10 bit,
// UVs 12 bit); images, nodes and materials are copied as they are. Needs three's draco_encoder.js (r160).
const fs = require('fs');
const ENC = process.env.DRACO_ENCODER || '/home/claude/vendor/three/examples/jsm/libs/draco/draco_encoder.js';
const QUANT = { POSITION: 14, NORMAL: 10, TEXCOORD_0: 12 };
const [, , inPath, outPath] = process.argv;
if (!inPath || !outPath) { console.error('usage: node glb-draco.cjs in.glb out.glb'); process.exit(2); }

function readGlb(buf) {
  if (buf.readUInt32LE(0) !== 0x46546c67) throw new Error('not a GLB');
  const jl = buf.readUInt32LE(12), json = JSON.parse(buf.slice(20, 20 + jl).toString('utf8'));
  const bin = buf.length > 20 + jl ? buf.slice(28 + jl, 28 + jl + buf.readUInt32LE(20 + jl)) : Buffer.alloc(0);
  return { json, bin };
}
function writeGlb(json, bin) {
  const pad = (b, c) => b.length % 4 ? Buffer.concat([b, Buffer.alloc(4 - b.length % 4, c)]) : b;
  const j = pad(Buffer.from(JSON.stringify(json)), 0x20), b = pad(bin, 0);
  const h = Buffer.alloc(12); h.writeUInt32LE(0x46546c67, 0); h.writeUInt32LE(2, 4); h.writeUInt32LE(12 + 8 + j.length + 8 + b.length, 8);
  const ch = (len, type) => { const c = Buffer.alloc(8); c.writeUInt32LE(len, 0); c.writeUInt32LE(type, 4); return c; };
  return Buffer.concat([h, ch(j.length, 0x4e4f534a), j, ch(b.length, 0x004e4942), b]);
}
const NCOMP = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
const CTYPE = { 5121: Uint8Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array };
function readAccessor(g, bin, i) {
  const a = g.accessors[i], v = g.bufferViews[a.bufferView], n = NCOMP[a.type], T = CTYPE[a.componentType];
  const off = (v.byteOffset || 0) + (a.byteOffset || 0), es = T.BYTES_PER_ELEMENT, stride = v.byteStride || n*es, out = new T(a.count*n);
  const raw = new Uint8Array(bin.buffer, bin.byteOffset, bin.length), tmp = new Uint8Array(out.buffer);
  for (let k = 0; k < a.count; k++) tmp.set(raw.subarray(off + k*stride, off + k*stride + n*es), k*n*es);   // copy: source may be unaligned
  return out;
}

require(ENC)({ onModuleLoaded: M => {
  const { json: g, bin } = readGlb(fs.readFileSync(inPath));
  const usedByDraco = new Set(), dracoViews = [];   // accessors whose data moves into Draco; new Draco payloads
  let done = 0, skipped = 0;
  for (const mesh of g.meshes || []) for (const p of mesh.primitives) {
    if (p.extensions && p.extensions.KHR_draco_mesh_compression) { skipped++; continue; }
    if ((p.mode ?? 4) !== 4 || p.targets || p.indices === undefined) { skipped++; continue; }
    const idx = readAccessor(g, bin, p.indices), nVerts = g.accessors[p.attributes.POSITION].count;
    const builder = new M.MeshBuilder(), dm = new M.Mesh(), enc = new M.Encoder(), ids = {};
    builder.AddFacesToMesh(dm, idx.length/3, Uint32Array.from(idx));
    for (const [name, ai] of Object.entries(p.attributes)) {
      const type = name === 'POSITION' ? M.POSITION : name === 'NORMAL' ? M.NORMAL : name.startsWith('TEXCOORD') ? M.TEX_COORD : name.startsWith('COLOR') ? M.COLOR : M.GENERIC;
      const arr = readAccessor(g, bin, ai), n = NCOMP[g.accessors[ai].type];
      if (!(arr instanceof Float32Array)) throw new Error(`${inPath}: ${name} is not float`);
      ids[name] = builder.AddFloatAttributeToMesh(dm, type, nVerts, n, arr);
    }
    enc.SetAttributeQuantization(M.POSITION, QUANT.POSITION); enc.SetAttributeQuantization(M.NORMAL, QUANT.NORMAL);
    enc.SetAttributeQuantization(M.TEX_COORD, QUANT.TEXCOORD_0); enc.SetSpeedOptions(3, 5);
    const out = new M.DracoInt8Array(), len = enc.EncodeMeshToDracoBuffer(dm, out);
    if (!len) throw new Error(`${inPath}: Draco encoding failed for ${mesh.name}`);
    const bytes = Buffer.alloc(len); for (let i = 0; i < len; i++) bytes[i] = out.GetValue(i);
    M.destroy(out); M.destroy(dm); M.destroy(builder); M.destroy(enc);
    usedByDraco.add(p.indices); Object.values(p.attributes).forEach(a => usedByDraco.add(a));
    p.extensions = { ...(p.extensions || {}), KHR_draco_mesh_compression: { bufferView: -1 - dracoViews.length, attributes: ids } };
    dracoViews.push(bytes); done++;
  }
  // Repack the binary chunk: every view still referenced (images, untouched accessors) plus the Draco payloads
  for (const i of usedByDraco) { delete g.accessors[i].bufferView; delete g.accessors[i].byteOffset; }
  const keep = new Set();
  for (const a of g.accessors) if (a.bufferView !== undefined) keep.add(a.bufferView);
  for (const im of g.images || []) if (im.bufferView !== undefined) keep.add(im.bufferView);
  for (const mesh of g.meshes || []) for (const p of mesh.primitives) {   // primitives that were already compressed
    const d = p.extensions && p.extensions.KHR_draco_mesh_compression; if (d && d.bufferView >= 0) keep.add(d.bufferView);
  }
  const views = [], parts = [], remap = new Map(); let off = 0;
  const add = buf => { const pad = (4 - off % 4) % 4; if (pad) { parts.push(Buffer.alloc(pad)); off += pad; }
    parts.push(buf); const v = { buffer: 0, byteOffset: off, byteLength: buf.length }; off += buf.length; views.push(v); return views.length - 1; };
  [...keep].sort((a, b) => a - b).forEach(i => { const v = g.bufferViews[i], s = v.byteOffset || 0;
    const ni = add(bin.slice(s, s + v.byteLength)); if (v.byteStride) views[ni].byteStride = v.byteStride; if (v.target) views[ni].target = v.target; remap.set(i, ni); });
  const dIdx = dracoViews.map(add);
  for (const a of g.accessors) if (a.bufferView !== undefined) a.bufferView = remap.get(a.bufferView);
  for (const im of g.images || []) if (im.bufferView !== undefined) im.bufferView = remap.get(im.bufferView);
  for (const mesh of g.meshes || []) for (const p of mesh.primitives) {
    const d = p.extensions && p.extensions.KHR_draco_mesh_compression;
    if (d) d.bufferView = d.bufferView < 0 ? dIdx[-1 - d.bufferView] : remap.get(d.bufferView);
  }
  g.bufferViews = views; g.buffers = [{ byteLength: off }];
  if (done) for (const k of ['extensionsUsed', 'extensionsRequired']) g[k] = [...new Set([...(g[k] || []), 'KHR_draco_mesh_compression'])];
  fs.writeFileSync(outPath, writeGlb(g, Buffer.concat(parts)));
  console.log(`${inPath}: ${done} primitives compressed, ${skipped} left, ${(bin.length/1e6).toFixed(2)} -> ${(off/1e6).toFixed(2)} MB binary`);
  process.exit(0);
} });
