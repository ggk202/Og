#!/usr/bin/env python3
"""Re-encodes a GLB's embedded PNG/JPEG textures as WebP (EXT_texture_webp): python3 tools/glb-webp.py in.glb out.glb
Colour, roughness and emissive maps: lossy WebP (quality 88). Normal maps: lossless WebP, since lossy noise reads
as bumps. An image keeps its original encoding when WebP isn't smaller. Resolution is never changed."""
import io, json, struct, sys
from PIL import Image

QUALITY = 88

def read_glb(path):
    d = open(path, 'rb').read()
    assert struct.unpack('<I', d[:4])[0] == 0x46546c67, 'not a GLB'
    jl = struct.unpack('<I', d[12:16])[0]
    g = json.loads(d[20:20 + jl])
    bl = struct.unpack('<I', d[20 + jl:24 + jl])[0] if len(d) > 20 + jl else 0
    return g, d[28 + jl:28 + jl + bl]

def write_glb(path, g, chunks):
    views, parts, off = [], [], 0
    for data, extra in chunks:
        pad = (-off) % 4
        if pad: parts.append(b'\0' * pad); off += pad
        views.append({'buffer': 0, 'byteOffset': off, 'byteLength': len(data), **extra}); parts.append(data); off += len(data)
    g['bufferViews'] = views; g['buffers'] = [{'byteLength': off}]
    j = json.dumps(g, separators=(',', ':')).encode(); j += b' ' * ((-len(j)) % 4)
    b = b''.join(parts); b += b'\0' * ((-len(b)) % 4)
    out = struct.pack('<III', 0x46546c67, 2, 12 + 8 + len(j) + 8 + len(b)) + struct.pack('<II', len(j), 0x4e4f534a) + j + struct.pack('<II', len(b), 0x004e4942) + b
    open(path, 'wb').write(out)

def main(src, dst):
    g, bin_ = read_glb(src)
    views = g.get('bufferViews', [])
    # which images are normal maps
    tex_src = lambda t: (t.get('extensions', {}).get('EXT_texture_webp', {}).get('source', t.get('source')))
    normal_imgs = set()
    for m in g.get('materials', []):
        if 'normalTexture' in m: normal_imgs.add(tex_src(g['textures'][m['normalTexture']['index']]))
    new_data = {}
    before = after = 0
    for i, im in enumerate(g.get('images', [])):
        if 'bufferView' not in im or im.get('mimeType') not in ('image/png', 'image/jpeg'): continue
        v = views[im['bufferView']]; raw = bin_[v.get('byteOffset', 0):v.get('byteOffset', 0) + v['byteLength']]
        img = Image.open(io.BytesIO(raw)); img.load()
        if img.mode not in ('RGB', 'RGBA'): img = img.convert('RGBA' if 'A' in img.getbands() else 'RGB')
        buf = io.BytesIO()
        if i in normal_imgs: img.save(buf, 'WEBP', lossless=True, method=6)
        else: img.save(buf, 'WEBP', quality=QUALITY, method=6)
        w = buf.getvalue(); before += len(raw)
        if len(w) < len(raw):
            new_data[i] = w; im['mimeType'] = 'image/webp'; after += len(w)
        else: after += len(raw)
    if new_data:
        for t in g.get('textures', []):
            s = tex_src(t)
            if s in new_data: t.setdefault('extensions', {})['EXT_texture_webp'] = {'source': s}
        g['extensionsUsed'] = sorted(set(g.get('extensionsUsed', [])) | {'EXT_texture_webp'})
    # rebuild the binary chunk with the same view order
    chunks = []
    img_view = {im['bufferView']: i for i, im in enumerate(g.get('images', [])) if 'bufferView' in im}
    for k, v in enumerate(views):
        extra = {x: v[x] for x in ('byteStride', 'target') if x in v}
        if k in img_view and img_view[k] in new_data: chunks.append((new_data[img_view[k]], extra))
        else: chunks.append((bin_[v.get('byteOffset', 0):v.get('byteOffset', 0) + v['byteLength']], extra))
    write_glb(dst, g, chunks)
    print(f'{src}: {len(new_data)} images to WebP, textures {before/1e6:.2f} -> {after/1e6:.2f} MB')

if __name__ == '__main__':
    if len(sys.argv) != 3: sys.exit('usage: glb-webp.py in.glb out.glb')
    main(sys.argv[1], sys.argv[2])
