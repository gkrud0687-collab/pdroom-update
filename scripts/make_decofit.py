# 장식(산타모자 등) 위치표 만들기: assets/decofit.json
# 장식 그림은 캐릭터의 idle_01 위에 그려진 512×512 그림이에요.
# 그림마다 "머리 가운데 열의 실제 꼭대기"를 재서, idle_01 대비 [dx, dy, s]를 저장해요.
#   화면에서: 장식을 s배로 키우고 (dx, dy)만큼 옮기면 그 그림의 머리에 맞아요 (512 기준).
# 실행: python3 scripts/make_decofit.py   (Pillow, numpy, scipy 필요)
import json, numpy as np
from PIL import Image
from scipy import ndimage

A = 'assets/'
hp = json.load(open(A + 'hatpos.json'))
man = json.load(open(A + 'manifest.json'))

def body_top(path, cx, half=8):
    a = np.array(Image.open(A + path).convert('RGBA'))[..., 3] > 100
    lab, n = ndimage.label(a)
    if n:
        sizes = ndimage.sum(a, lab, range(1, n + 1))
        a = lab == (1 + int(np.argmax(sizes)))   # 효과선 빼고 몸통만
    ys = []
    for x in range(int(cx) - half, int(cx) + half + 1):
        col = np.where(a[:, x])[0]
        if len(col): ys.append(col[0])
    return float(np.median(ys)) if ys else None

out = {}
for c in man['characters']:
    base = f"characters/{c['id']}/{c['id']}_idle_01.png"
    bx, _, bw = hp[base]; by = body_top(base, bx)
    for anim in c['anims'].values():
        for f in anim['frames']:
            if f not in hp: continue
            cx, _, w = hp[f]
            ty = body_top(f, cx)
            if ty is None: continue
            s = w / bw
            s = 1.0 if abs(s - 1) < 0.25 else round(s, 3)
            out[f] = [round(cx - bx * s, 1), round(ty - by * s, 1), s]
# 목도리처럼 목에 두르는 장식은 머리 꼭대기만으로는 안 맞는 그림이 있어서, 눈으로 보고 그림마다 더 옮긴 값([ox, oy] 또는 "hide")
tune = json.load(open('scripts/decotune.json'))
for f, t in tune.items():
    if f not in out: continue
    if t == 'hide': del out[f]
    else: out[f] = [round(out[f][0] + t[0], 1), round(out[f][1] + t[1], 1), out[f][2]]
json.dump(out, open(A + 'decofit.json', 'w'), ensure_ascii=False, indent=0)
print(len(out), 'frames')
