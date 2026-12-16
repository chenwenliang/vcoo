# 用法：cd $WORK && python3 <本目录>/compress.py <仓库根目录>
# 把 out/<语言>-sN.png 压成 128 色 PNG，放到 apps/web/public/install/<语言>/dl-N.png
import os, sys
from PIL import Image
root = sys.argv[1]
for L in ['zh', 'en', 'ja']:
    os.makedirs(f'{root}/apps/web/public/install/{L}', exist_ok=True)
    for n, step in [('s1', 1), ('s3', 3), ('s4', 4), ('s5', 5), ('s6', 6)]:
        im = Image.open(f'out/{L}-{n}.png').convert('RGB')
        q = im.quantize(colors=128, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE)
        p = f'{root}/apps/web/public/install/{L}/dl-{step}.png'
        q.save(p, optimize=True)
        print(p, im.size, os.path.getsize(p) // 1024, 'KB')
