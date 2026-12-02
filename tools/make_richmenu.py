"""產生 LINE 圖文選單圖片（2500×1686，大型 2×3 六格；2026-12-02 由三格改為六格）。

上排和原本三格相同（同仁不用重新記位置），下排新增換班、改班、請假。
LINE 官方帳號後台：版型選「大型」六格，區塊 A～F 依序連到
?page=apply、?page=overtime、?page=mine、?page=swap、?page=change、?page=leave。

用法：python tools/make_richmenu.py [輸出路徑]（需要 Pillow 與 Windows 的微軟正黑體）
預設輸出 assets/richmenu.png。改文字或顏色後重新執行即可。
"""
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

W, H = 2500, 1686
ROW_H = 843
S = 2                                   # 先畫兩倍大再縮小，邊緣比較平滑
GREEN = (6, 199, 85)
DARK = (31, 35, 40)
GRAY = (107, 114, 128)
LINE = (229, 231, 235)
WHITE = (255, 255, 255)
LIGHT = (247, 248, 249)

FONT_DIR = Path('C:/Windows/Fonts')
BOLD = str(FONT_DIR / 'msjhbd.ttc')
REG = str(FONT_DIR / 'msjh.ttc')

# (標題, 副標, 圖示)
CELLS = [
    ('我想提前下班', '送出申請', 'clock'),
    ('申請加班', '事前申請・事後補登', 'overtime'),
    ('我的班表與申請', '看班表・查進度', 'list'),   # 2026-12-02 改名（本週班表＋當月班表）
    ('換班', '和同仁互換班別', 'swap'),
    ('改班', '改自己的班別', 'change'),
    ('請假', '幾點到幾點・整天', 'leave'),
]
MINE = 2   # 「我的班表與申請」的位置：唯一和其他格不同的一格

MINT = (232, 247, 238)
MINT2 = (220, 243, 229)
PALE = (243, 244, 246)
DEEP_GREEN = (4, 122, 53)

# 配色版本：一般格底色、「我的申請」底色、「我的申請」標題色、格線色、格線粗細
STYLES = {
    'A': dict(bg=WHITE, mine=MINT, mine_title=DARK, line=LINE, line_w=4),        # 全白＋我的申請淡綠
    'B': dict(bg=WHITE, mine=PALE, mine_title=DARK, line=LINE, line_w=4),        # 全白＋我的申請淡灰
    'C': dict(bg=LIGHT, mine=MINT2, mine_title=DARK, line=WHITE, line_w=14),     # 淺灰卡片＋白色粗格線
    'D': dict(bg=WHITE, mine=MINT, mine_title=DEEP_GREEN, line=LINE, line_w=4),  # A＋我的申請標題綠色
}
DEFAULT_STYLE = 'A'


def s(v):
    return int(v * S)


def icon_clock(d, cx, cy, r, color, bg):
    w = s(16)
    d.ellipse([cx - r, cy - r, cx + r, cy + r], outline=color, width=w)
    d.line([cx, cy, cx, cy - r * 0.58], fill=color, width=w)        # 分針
    d.line([cx, cy, cx + r * 0.45, cy + r * 0.22], fill=color, width=w)  # 時針
    d.ellipse([cx - w, cy - w, cx + w, cy + w], fill=color)
    # 右上角的「提早」箭頭
    ax, ay = cx + r * 0.95, cy - r * 0.95
    d.ellipse([ax - s(46), ay - s(46), ax + s(46), ay + s(46)], fill=color)
    d.line([ax - s(20), ay + s(20), ax + s(18), ay - s(18)], fill=bg, width=s(12))
    d.line([ax - s(8), ay - s(20), ax + s(20), ay - s(20)], fill=bg, width=s(12))
    d.line([ax + s(20), ay - s(20), ax + s(20), ay + s(8)], fill=bg, width=s(12))


def icon_list(d, cx, cy, r, color, bg):
    w = s(16)
    x0, y0, x1, y1 = cx - r * 0.78, cy - r, cx + r * 0.78, cy + r
    d.rounded_rectangle([x0, y0, x1, y1], radius=s(28), outline=color, width=w)
    d.rounded_rectangle([cx - r * 0.36, y0 - s(22), cx + r * 0.36, y0 + s(30)], radius=s(14), fill=color)
    for i, yy in enumerate((cy - r * 0.3, cy + r * 0.1, cy + r * 0.5)):
        # 打勾
        bx = x0 + r * 0.32
        d.line([bx - s(16), yy, bx - s(4), yy + s(14)], fill=color, width=s(11))
        d.line([bx - s(4), yy + s(14), bx + s(20), yy - s(14)], fill=color, width=s(11))
        d.line([bx + s(46), yy, x1 - r * 0.25, yy], fill=color, width=s(12))


def icon_person(d, cx, cy, r, color, bg):
    hr = r * 0.42
    d.ellipse([cx - hr, cy - r * 0.95, cx + hr, cy - r * 0.95 + 2 * hr], fill=color)
    d.chord([cx - r * 0.85, cy + r * 0.05, cx + r * 0.85, cy + r * 1.75], 180, 360, fill=color)
    # 右下角的打勾徽章
    bx, by, br = cx + r * 0.72, cy + r * 0.62, s(50)
    d.ellipse([bx - br - s(10), by - br - s(10), bx + br + s(10), by + br + s(10)], fill=bg)
    d.ellipse([bx - br, by - br, bx + br, by + br], fill=GREEN)
    d.line([bx - s(22), by, bx - s(6), by + s(18)], fill=WHITE, width=s(12))
    d.line([bx - s(6), by + s(18), bx + s(24), by - s(16)], fill=WHITE, width=s(12))


def icon_overtime(d, cx, cy, r, color, bg):
    w = s(16)
    d.ellipse([cx - r, cy - r, cx + r, cy + r], outline=color, width=w)
    d.line([cx, cy, cx, cy - r * 0.58], fill=color, width=w)        # 分針
    d.line([cx, cy, cx - r * 0.45, cy + r * 0.22], fill=color, width=w)  # 時針
    d.ellipse([cx - w, cy - w, cx + w, cy + w], fill=color)
    # 右上角的「＋」徽章
    ax, ay, ar = cx + r * 0.95, cy - r * 0.95, s(46)
    d.ellipse([ax - ar - s(10), ay - ar - s(10), ax + ar + s(10), ay + ar + s(10)], fill=bg)
    d.ellipse([ax - ar, ay - ar, ax + ar, ay + ar], fill=color)
    d.line([ax - s(22), ay, ax + s(22), ay], fill=bg, width=s(12))
    d.line([ax, ay - s(22), ax, ay + s(22)], fill=bg, width=s(12))


def icon_swap(d, cx, cy, r, color, bg):
    w = s(16)
    # 上：往右的箭頭；下：往左的箭頭
    y1, y2 = cy - r * 0.38, cy + r * 0.38
    d.line([cx - r, y1, cx + r * 0.9, y1], fill=color, width=w)
    d.line([cx + r * 0.9, y1, cx + r * 0.45, y1 - r * 0.42], fill=color, width=w)
    d.line([cx - r * 0.9, y2, cx + r, y2], fill=color, width=w)
    d.line([cx - r * 0.9, y2, cx - r * 0.45, y2 + r * 0.42], fill=color, width=w)


def calendar(d, cx, cy, r, color):
    w = s(16)
    x0, y0, x1, y1 = cx - r, cy - r * 0.85, cx + r, cy + r
    d.rounded_rectangle([x0, y0, x1, y1], radius=s(24), outline=color, width=w)
    d.line([x0, y0 + r * 0.5, x1, y0 + r * 0.5], fill=color, width=w)
    for xx in (cx - r * 0.5, cx + r * 0.5):
        d.line([xx, y0 - r * 0.25, xx, y0 + r * 0.2], fill=color, width=w)
    return x0, y0 + r * 0.5, x1, y1


def icon_change(d, cx, cy, r, color, bg):
    x0, top, x1, y1 = calendar(d, cx, cy, r, color)
    my = (top + y1) / 2
    d.line([cx - r * 0.45, my, cx - r * 0.1, my + r * 0.32], fill=color, width=s(16))
    d.line([cx - r * 0.1, my + r * 0.32, cx + r * 0.5, my - r * 0.3], fill=color, width=s(16))


def icon_leave(d, cx, cy, r, color, bg):
    x0, top, x1, y1 = calendar(d, cx, cy, r, color)
    my = (top + y1) / 2
    # 月曆上的太陽（休息）
    d.ellipse([cx - r * 0.22, my - r * 0.22, cx + r * 0.22, my + r * 0.22], fill=color)
    for dx, dy in ((0.42, 0), (-0.42, 0), (0, 0.4), (0, -0.4)):
        d.line([cx + r * dx * 0.8, my + r * dy * 0.8, cx + r * dx * 1.15, my + r * dy * 1.15], fill=color, width=s(10))


ICONS = {'clock': icon_clock, 'overtime': icon_overtime, 'list': icon_list, 'person': icon_person,
         'swap': icon_swap, 'change': icon_change, 'leave': icon_leave}


def centered(d, cx, y, text, font, fill):
    l, t, r, b = d.textbbox((0, 0), text, font=font)
    d.text((cx - (r - l) / 2 - l, y - t), text, font=font, fill=fill)


def main(out, style=DEFAULT_STYLE):
    st = STYLES[style]
    img = Image.new('RGB', (s(W), s(H)), WHITE)
    d = ImageDraw.Draw(img)
    title_f = ImageFont.truetype(BOLD, s(118))
    sub_f = ImageFont.truetype(REG, s(60))
    bounds = [0, 833, 1667, 2500]
    for i, (title, sub, icon) in enumerate(CELLS):
        bg = st['mine'] if i == MINE else st['bg']
        fg = st['mine_title'] if i == MINE else DARK
        subc = GRAY
        col, top = i % 3, (i // 3) * ROW_H
        x0, x1 = s(bounds[col]), s(bounds[col + 1])
        d.rectangle([x0, s(top), x1, s(top + ROW_H)], fill=bg)
        cx = (x0 + x1) / 2
        ICONS[icon](d, cx, s(top + 270), s(130), GREEN if bg != GREEN else WHITE, bg)
        # 標題太長（「我的班表與申請」七個字）就縮小字級，左右至少留 6% 空白
        tf, size = title_f, 118
        while d.textlength(title, font=tf) > (x1 - x0) * 0.88 and size > 70:
            size -= 2
            tf = ImageFont.truetype(BOLD, s(size))
        centered(d, cx, s(top + 500), title, tf, fg)
        centered(d, cx, s(top + 660), sub, sub_f, subc)
    # 格子之間的分隔線
    lw = s(st['line_w'])
    d.line([0, s(ROW_H), s(W), s(ROW_H)], fill=st['line'], width=lw)
    for x in (833, 1667):
        d.line([s(x), 0, s(x), s(H)], fill=st['line'], width=lw)
    img = img.resize((W, H), Image.LANCZOS)
    out.parent.mkdir(parents=True, exist_ok=True)
    img.save(out, optimize=True)
    print(f'{out}  {out.stat().st_size // 1024} KB')


if __name__ == '__main__':
    # 用法：python tools/make_richmenu.py [版本 A/B/C/D] [輸出路徑]
    style = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_STYLE
    default = Path(__file__).resolve().parents[1] / 'assets' / 'richmenu.png'
    main(Path(sys.argv[2]) if len(sys.argv) > 2 else default, style)
