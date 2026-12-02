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
# 옆모습용 장식이 따로 있는 캐릭터: 서 있는(idle) 그림만 정면용, 나머지는 walk_01 위에 그린 옆모습용을 써요
#   → 4번째 값 'side'. 옆모습용 위치는 walk_01 기준으로 다시 계산해요.
SIDE = {'fennec'}
for c in man['characters']:
    if c['id'] not in SIDE: continue
    wk = f"characters/{c['id']}/{c['id']}_walk_01.png"
    wdx, wdy, ws = out[wk]
    for anim_name, anim in c['anims'].items():
        if anim_name == 'idle': continue
        for f in anim['frames']:
            if f not in out: continue
            dx, dy, s = out[f]; k = s / ws
            out[f] = [round(dx - wdx * k, 1), round(dy - wdy * k, 1), round(k, 3), 'side']
# 꼬리에 다는 장식(족제비 리본): 머리 대신 꼬리 끝의 갈색 털 덩어리 가운데를 따라가요 (크기는 그대로)
TAIL = {'ferret'}
def tail_center(path):
    a = np.array(Image.open(A + path).convert('RGBA')).astype(int)
    r, g, b, al = a[..., 0], a[..., 1], a[..., 2], a[..., 3]
    m = (al > 200) & (r > 80) & (r < 175) & (r - g > 12) & (r - g < 45) & (r - b > 15) & (g > 55)
    m = ndimage.binary_opening(m, iterations=2)
    lab, n = ndimage.label(m)
    if not n: return None
    sizes = ndimage.sum(m, lab, range(1, n + 1))
    ys, xs = np.where(lab == 1 + int(np.argmax(sizes)))
    return xs.mean(), ys.mean()
for c in man['characters']:
    if c['id'] not in TAIL: continue
    bases = {'front': tail_center(f"characters/{c['id']}/{c['id']}_idle_01.png"),
             'side': tail_center(f"characters/{c['id']}/{c['id']}_walk_01.png")}
    for anim_name, anim in c['anims'].items():
        v = 'front' if anim_name == 'idle' else 'side'
        for f in anim['frames']:
            t = tail_center(f)
            if t is None: out.pop(f, None); continue
            out[f] = [round(t[0] - bases[v][0], 1), round(t[1] - bases[v][1], 1), 1.0, v]
# 그림마다 눈으로 보고 더 옮긴 값([ox, oy] 또는 "hide") 머리 꼭대기만으로는 안 맞는 그림이 있어서, 눈으로 보고 그림마다 더 옮긴 값([ox, oy] 또는 "hide")
tune = json.load(open('scripts/decotune.json'))
for f, t in tune.items():
    if f not in out: continue
    if t == 'hide': del out[f]
    else: out[f] = [round(out[f][0] + t[0], 1), round(out[f][1] + t[1], 1)] + out[f][2:]
json.dump(out, open(A + 'decofit.json', 'w'), ensure_ascii=False, indent=0)
print(len(out), 'frames')
