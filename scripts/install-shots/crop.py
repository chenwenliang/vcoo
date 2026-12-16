from PIL import Image, ImageDraw
import sys
Y=(0xFF,0xD4,0x00); INK=(0x14,0x14,0x14)
# (raw source, crop box, highlight box) in raw 2x pixels; highlight per language where layout differs
SPEC={
 's1':('s1',(1100,0,2200,363),{'*':(1395,155,2050,302)}),
 's3':('s3',(0,0,1100,300),{'*':(236,86,724,166)}),
 's4':('s45',(1560,168,2200,300),{'en':(1872,194,2190,270),'zh':(1944,194,2190,270),'ja':(1832,194,2190,270)}),
 's5':('s45',(0,170,1100,420),{'en':(40,300,312,384),'zh':(40,300,382,384),'ja':(40,300,668,384)}),
 's6':('s6',(1290,60,2200,590),{'en':(1314,398,1918,472),'zh':(1314,356,1918,430),'ja':(1314,398,1918,472)}),
}
for L in ['zh','en','ja']:
  for name,(src,crop,hl) in SPEC.items():
    im=Image.open(f'raw-{L}-{src}.png').convert('RGB')
    b=hl.get(L,hl.get('*'))
    d=ImageDraw.Draw(im)
    d.rounded_rectangle([b[0]-4,b[1]-4,b[2]+4,b[3]+4],radius=14,outline=INK,width=3)
    d.rounded_rectangle(b,radius=12,outline=Y,width=7)
    im.crop(crop).save(f'out/{L}-{name}.png')
