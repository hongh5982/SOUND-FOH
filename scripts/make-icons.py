"""Make the app icon (build/icon.png 1024x1024, icon.ico, icon.icns): the orange S of the logo on a dark rounded square.
Run: python3 scripts/make-icons.py (needs Pillow)."""
import sys
from PIL import Image, ImageDraw, ImageFilter
import re, base64, io, os
# The logo is the one built into index.html (S in orange #ff7a59, the rest grey, transparent background).
root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
html = open(os.path.join(root, 'index.html'), encoding='utf-8').read()
logo = re.search(r'data:image/png;base64,([A-Za-z0-9+/=]+)', html).group(1)
im = Image.open(io.BytesIO(base64.b64decode(logo))).convert('RGBA')
out = os.path.join(root, 'build', 'icon.png')
px = im.load(); W, H = im.size
mask = Image.new('L', im.size, 0); m = mask.load()
for y in range(H):
    for x in range(W):
        r,g,b,a = px[x,y]
        if a > 64 and r > 150 and r - g > 60 and r - b > 60:   # orange pixels only (the S); the rest is grey
            m[x,y] = a
bbox = mask.getbbox(); print('S bbox', bbox)
x0,y0,x1,y1 = max(bbox[0]-3,0), max(bbox[1]-3,0), min(bbox[2]+3,W), min(bbox[3]+3,H)
for y in range(y0,y1):           # keep the soft edge: any orange-ish pixel near the S
    for x in range(x0,x1):
        r,g,b,a = px[x,y]
        if r - b > 40: m[x,y] = a
S = mask.crop((x0,y0,x1,y1)); S = S.crop(S.getbbox())
N, SS = 1024, 4                       # draw at 4x, then downscale for smooth edges
big = N*SS
bg = Image.new('RGBA', (big,big), (0,0,0,0))
d = ImageDraw.Draw(bg)
inset = int(100/1024*big)             # macOS-style margin around the tile
d.rounded_rectangle([inset,inset,big-inset,big-inset], radius=int(185/1024*big), fill=(0x0e,0x10,0x12,255))
tile = big-2*inset
h = int(tile*0.66); w = int(S.width*h/S.height)
Sb = S.resize((w,h), Image.LANCZOS)
orange = Image.new('RGBA', (w,h), (0xff,0x7a,0x59,255))
bg.paste(orange, ((big-w)//2, (big-h)//2), Sb)
icon = bg.resize((N,N), Image.LANCZOS)
icon.save(out)
icon.save(os.path.join(root, 'build', 'icon.ico'), sizes=[(16,16),(24,24),(32,32),(48,48),(64,64),(128,128),(256,256)])
icon.save(os.path.join(root, 'build', 'icon.icns'))
