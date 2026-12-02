"""比對「原始排班表」和系統產生的「最新班表」：用加班費專案的 loaders 逐格解析，列出不同的格子。

差異應該只有主管核准過的換班、改班；其他格子（含表頭日期、人員列）都要一樣，
代表加班費程式改讀最新班表不會讀錯。請假會在代號下一行加「請假」，文字不同但解析結果相同，
所以也會列在「改」裡，請確認箭頭兩邊的班別一樣。

用法（用 OvertimeSalary 的虛擬環境）：
  ..\\OvertimeSalary\\.venv\\Scripts\\python.exe -I tools\\compare_latest.py ..\\OvertimeSalary 原始.xlsx 最新.xlsx
輸出含人名，只印在畫面上，不寫檔。
"""
import sys
from datetime import date
from pathlib import Path

ot_dir = Path(sys.argv[1]).resolve()
sys.path.insert(0, str(ot_dir))
import openpyxl  # noqa: E402
import config  # noqa: E402
import loaders  # noqa: E402


def grid(path):
    """{工作表: {(姓名, 日期): (原始文字, 解析結果)}}，版面照 loaders.load_schedule。"""
    wb = openpyxl.load_workbook(path, data_only=True)
    out = {}
    for sn in wb.sheetnames:
        if not (len(sn) == 5 and sn.isdigit() and 1 <= int(sn[3:]) <= 12):
            continue
        y, m = int(sn[:3]) + 1911, int(sn[3:])
        ws = wb[sn]
        cells = {}
        for c in range(2, 34):
            hdr = ws.cell(4, c).value
            if not hasattr(hdr, 'day'):
                break
            d = date(y, m, hdr.day)
            for r in config.SCHEDULE_ROWS:
                name = loaders.norm_name(ws.cell(r, 1).value)
                if name:
                    raw = ws.cell(r, c).value
                    p = loaders.parse_code(raw, d)
                    cells[(name, d)] = (str(raw or '').replace('\n', ' '), (p.code, p.start, p.end, p.unknown))
        out[sn] = cells
    return out


def main():
    a, b = grid(sys.argv[2]), grid(sys.argv[3])
    problems, changed, same = [], [], 0
    for sn in sorted(set(a) | set(b)):
        if sn not in a or sn not in b:
            problems.append(f'工作表 {sn} 只在{"原始" if sn in a else "最新"}班表')
            continue
        ka, kb = set(a[sn]), set(b[sn])
        for k in sorted(ka ^ kb):
            problems.append(f'{sn} {k[0]} {k[1]:%m/%d} 只在{"原始" if k in ka else "最新"}班表（表頭日期或人員列不同）')
        for k in sorted(ka & kb):
            (ra, pa), (rb, pb) = a[sn][k], b[sn][k]
            if pa == pb and ra == rb:
                same += 1
            else:
                changed.append(f'{k[1]:%m/%d} {k[0]}：{ra or "空白"} → {rb or "空白"}')
    print(f'相同 {same} 格、不同 {len(changed)} 格、版面問題 {len(problems)} 項')
    for x in changed:
        print('  改：' + x)
    for x in problems:
        print('  ⚠ ' + x)
    sys.exit(1 if problems else 0)


if __name__ == '__main__':
    main()
