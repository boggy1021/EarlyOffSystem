"""
用今年的排班表（列印檔）做明年的空白樣板：每月一張工作表，班別格子加下拉選單、預設文字格式。
（2026-12-03 使用者要求：避免「7-3」被 Excel 存成日期這類打錯。）

用 Excel 本身操作（pywin32），格式、列印設定、合併儲存格才會和原本一模一樣。

用法：python tools/make_template_116.py <今年排班表.xlsx> [輸出檔]
      例：python tools/make_template_116.py "C:/Users/boggy/Downloads/115年排班表.xlsx"
      預設輸出 output/116年排班表.xlsx（民國年 = 來源年 + 1）。

做的事：
- 以來源檔最後一個月（例如 11512）為底，複製 12 張「NNNMM」工作表；人員名單照最後一個月。
- 日期列公式改成 =DATE(民國年+1911, 月, 1)。原本的 =DATE(115,…) 被 Excel 當成 2015 年，
  115 年剛好和 2015 年日曆相同才沒出錯；116 年會變成 2016（閏年），2 月起星期全錯。
- 清空班別、上方備註列、月休天數、表格下方的字；班別格子設成文字格式。
- 下拉選單（CHOICES，放在「選項」工作表淡黃底的範圍，那裡也寫了使用注意事項）：清單以外的字跳警告但可以保留
  （支援人員「7-5↵名字」這類）。▲ 開門班和原本一樣是兩行「▲↵7-5」（選項本身含換行）。
- 星期日預先填 off。凍結上方 5 列與姓名欄。
- 手動上的底色清掉，改成依內容自動上色（使用者 2026-12-03 指定）：off 灰色；11 點開始的班紫色（含消RO）；
  其他超過 18:00 下班的班橙色（E、10'-7…）；7-1 沿用原本顏色；▲ 開門班整格紅字（只讓 ▲ 變紅需要巨集，使用者選擇不用）；
  當月沒有的日期（例如 2 月 29–31 日）整欄深灰。
"""
import datetime
import os
import re
import sys

import win32com.client as win32

# 和 test/shift.test.js「116 年排班表下拉選單」的清單相同（兩個程式都讀得懂）
CHOICES = ['7-5', '7-3', 'E', 'off', '▲\n7-5', '▲\n7-3', '▲\n7-1', '7-1', '11-6', '11-5',
           "10'-6'", "10'-7'", "10'-7", "10'-8", '消RO 11-6', "消RO 11-7'", 'V']
PURPLE_CODES = ['11-6', '11-5', '消RO 11-6', "消RO 11-7'"]      # 11 點開始（消RO 也算紫色，使用者決定）
ORANGE_CODES = ['E', "10'-7", "10'-7'", "10'-8"]                # 18:00 以後下班

XL_VALIDATE_LIST, XL_ALERT_WARNING, XL_BETWEEN = 3, 2, 1
XL_CELL_VALUE, XL_EXPRESSION, XL_EQUAL = 1, 2, 3
XL_NONE = -4142
XLSX = 51
GRAY = 0xD9D9D9          # off（和原本手動上的灰色相同）
DARK = 0xA6A6A6          # 當月沒有的日期
RED = 0x0000FF           # ▲ 開門班的字（BGR）
OPT_LAST = 31            # 「選項」A2:A31 是下拉選單的範圍（淡黃底）
HOL_LAST = 60            # 「選項」C2:D60 是國定假日（日期、名稱）
NOTE_COL = 6             # 使用說明寫在 F 欄

# 國定假日（只要放假日，週六日落在假日的也列，方便對照）。表頭這些日期自動紅字。
# 116 年：行政院人事行政總處公告（115/05/21）的辦公日曆表，總放假日 121 日、沒有補班；
# 教師節 9/28 不在連假表裡但也放假（2025 年修法新增），算進去才是 121 日。
HOLIDAYS = {
    116: [
        ('2027-01-01', '開國紀念日'), ('2027-02-04', '除夕前一日'), ('2027-02-05', '除夕'),
        ('2027-02-06', '春節'), ('2027-02-07', '春節'), ('2027-02-08', '春節'),
        ('2027-02-09', '春節補假'), ('2027-02-10', '春節補假'), ('2027-02-28', '和平紀念日'),
        ('2027-03-01', '和平紀念日補假'), ('2027-04-04', '兒童節'), ('2027-04-05', '清明節'),
        ('2027-04-06', '兒童節補假'), ('2027-04-30', '勞動節補假'), ('2027-05-01', '勞動節'),
        ('2027-06-09', '端午節'), ('2027-09-15', '中秋節'), ('2027-09-28', '教師節'),
        ('2027-10-10', '國慶日'), ('2027-10-11', '國慶日補假'), ('2027-10-25', '臺灣光復暨金門古寧頭大捷紀念日'),
        ('2027-12-24', '行憲紀念日補假'), ('2027-12-25', '行憲紀念日'), ('2027-12-31', '開國紀念日補假（117 年）'),
    ],
}

# 「選項」工作表 F 欄的使用說明（給排班的行政同仁）
NOTES = [
    '【班別下拉選單】',
    '・左邊淡黃色的格子（A2–A31）就是每個月班別格子的下拉選單。',
    '・要新增班別：在淡黃色範圍裡，接在最後一個班別的下面填，中間不要留空白格（空白格以下的不會出現在選單）。',
    '・要拿掉班別：清空那一格後，把下面的往上移，不要留空白格。',
    '・開門班「▲」要和班別分兩行：打 ▲ 後按 Alt+Enter 換行，再打班別。',
    '・⚠ 新的班別代號（不是改名，是新的時段），提前下班系統和加班費程式不一定讀得懂：新增前請先告訴陳醫師。',
    '・不要改這個分頁的名稱，也不要把淡黃色範圍搬到別的地方。',
    '',
    '【國定假日】',
    '・C 欄填日期（例如 2027/1/1）、D 欄填名稱，填在淡綠色範圍裡。填了的日期，各月份表頭的日期和星期會自動變紅字（週六、週日本來就紅）。',
    '・已預先填好人事行政總處公告的 116 年放假日。換新年度時，把這裡換成新年度的放假日。',
    '・上方「元旦連假」「春節連假」這類備註仍要自己在各月份第 2、3 列寫。',
    '',
    '【打班表時】',
    '・用下拉選單選最不會錯。清單以外的字會跳警告：打錯就按「否」重打；支援人員（例如 7-5 換行 名字）按「是」保留。',
    '・顏色會自動上：off 灰色、11 點開始的班紫色、18:00 以後下班的班橙色、開門班 ▲ 紅字、當月沒有的日期深灰、週末與國定假日的日期紅字。不用手動塗。',
    '・星期天已經預先填好 off，有人星期天上班直接改掉即可。',
    '',
    '【人員異動】',
    '・新增員工：在人員之間（或最後一位的下面、「▲需來開門」的上面）按右鍵列號 →「插入」，填上名字。下拉選單和顏色會自動跟著過來。',
    '・插入後，把右邊「夜班次數」「休假天數」兩格從上一列複製下來；星期天的 off 也要自己補。',
    '・員工離職：從他離職後的月份起，把那一列整列刪除（右鍵列號 →「刪除」）。',
    '・⚠ 人員之間不能有空白列：系統讀到空白的名字就停止，下面的人都讀不到。',
    '・名字要和提前下班系統「員工」表的名字一模一樣（新名字系統會自動新增並通知主管）。',
    '・每個月是獨立的一張，從異動那個月起，後面每張都要改。',
]


def rgb(r, g, b):
    return r + g * 256 + b * 65536   # Excel 的顏色是 BGR


PURPLE = rgb(222, 205, 240)
ORANGE = rgb(248, 203, 173)


def fill_option_sheet(wb, opt, year, with_choices):
    """「選項」工作表：A 欄班別下拉選項（淡黃）、C:D 國定假日（淡綠）、F 欄使用說明；以及兩個名稱。
    with_choices=False 時不動 A 欄（給已經在用的檔案補國定假日）。"""
    if with_choices:
        # 下拉選項（不隱藏，2026-12-03 使用者要求）：A2:A(OPT_LAST) 淡黃底是可以改的範圍，
        # 名稱「班別選項」＝範圍內從上往下連續填了幾格就取幾格（空白格不會出現在選單裡）
        opt.Range('A1').Value = '班別（下拉選單）'
        opt.Range('A1').Font.Bold = True
        rng = opt.Range('A2:A%d' % OPT_LAST)
        rng.NumberFormat = '@'
        rng.WrapText = True
        rng.Interior.Color = rgb(255, 242, 204)
        rng.Borders.LineStyle = 1
        for i, c in enumerate(CHOICES, 2):
            opt.Cells(i, 1).Value = c
        opt.Columns('A').ColumnWidth = 16
        wb.Names.Add('班別選項', '=OFFSET(選項!$A$2,0,0,MAX(1,COUNTA(選項!$A$2:$A$%d)),1)' % OPT_LAST)
    # 國定假日：日期 C、名稱 D
    opt.Range('C1').Value = '國定假日（日期）'
    opt.Range('D1').Value = '名稱'
    opt.Range('C1:D1').Font.Bold = True
    hol = opt.Range('C2:D%d' % HOL_LAST)
    hol.Interior.Color = rgb(226, 239, 218)
    hol.Borders.LineStyle = 1
    opt.Range('C2:C%d' % HOL_LAST).NumberFormat = 'yyyy/m/d (aaa)'
    for i, (d, name) in enumerate(HOLIDAYS.get(year, []), 2):
        y, m, dd = map(int, d.split('-'))
        opt.Cells(i, 3).Formula = '=DATE(%d,%d,%d)' % (y, m, dd)
        opt.Cells(i, 3).Value = opt.Cells(i, 3).Value          # 存成日期值，不留公式
        opt.Cells(i, 4).Value = name
    opt.Columns('B').ColumnWidth = 3
    opt.Columns('C').ColumnWidth = 18
    opt.Columns('D').ColumnWidth = 30
    opt.Columns('E').ColumnWidth = 3
    opt.Columns(NOTE_COL).ColumnWidth = 110
    for i, line in enumerate(NOTES, 1):
        opt.Cells(i, NOTE_COL).Value = line
        opt.Cells(i, NOTE_COL).Font.Bold = line.startswith('【')
    try:
        wb.Names('國定假日').Delete()
    except Exception:
        pass
    wb.Names.Add('國定假日', '=選項!$C$2:$C$%d' % HOL_LAST)


def header_colors(ws):
    """表頭（日期、星期）週六、週日與「選項」國定假日自動紅字（原本是照來源月份手動塗的）。"""
    head = ws.Range('B4:AF5')
    head.Font.ColorIndex = -4105                          # 自動（黑）
    head.FormatConditions.Delete()
    fc = head.FormatConditions.Add(
        XL_EXPRESSION, None, '=AND(B$4<>"",OR(WEEKDAY(B$4,2)>=6,COUNTIF(國定假日,B$4)>0))')
    fc.Font.Color = RED


def main():
    src = os.path.abspath(sys.argv[1])
    m = re.search(r'(\d{3})年', os.path.basename(src))
    if not m:
        sys.exit('檔名要有「NNN年」')
    year = int(m.group(1)) + 1
    out = os.path.abspath(sys.argv[2] if len(sys.argv) > 2 else
                          os.path.join(os.path.dirname(__file__), '..', 'output', '%d年排班表.xlsx' % year))
    os.makedirs(os.path.dirname(out), exist_ok=True)
    if os.path.exists(out):
        os.remove(out)

    xl = win32.DispatchEx('Excel.Application')
    xl.Visible = False
    xl.DisplayAlerts = False
    xl.AutomationSecurity = 3      # 不執行巨集
    wb = xl.Workbooks.Open(src, ReadOnly=True)
    try:
        olds = [wb.Worksheets(i).Name for i in range(1, wb.Worksheets.Count + 1)]
        base = wb.Worksheets(olds[-1])

        # 找人員列：第 6 列起到「▲需來開門」前一列
        last = 6
        while True:
            v = base.Cells(last + 1, 1).Value
            if v is None or str(v).startswith('▲') or str(v).startswith('※'):
                break
            last += 1
        area_addr = 'B6:AF%d' % last

        # 沿用原本條件式格式的顏色（cellIs 等於某代號）
        colors = {}
        fcs = base.Range(area_addr).FormatConditions
        for i in range(1, fcs.Count + 1):
            fc = fcs.Item(i)
            try:
                f = fc.Formula1
                code = f.strip('=').strip('"')
                if code not in colors and fc.Interior.Color is not None:
                    colors[code] = (fc.Interior.Color, fc.Font.Color)
            except Exception:
                pass
        keep = {'7-1': colors.get('7-1', (rgb(255, 242, 204), None))}
        colors = dict(keep)
        colors['off'] = (GRAY, None)
        for c in PURPLE_CODES:
            colors[c] = (PURPLE, None)
        for c in ORANGE_CODES:
            colors[c] = (ORANGE, None)

        opt = wb.Worksheets.Add(None, wb.Sheets(wb.Sheets.Count))
        opt.Name = '選項'
        fill_option_sheet(wb, opt, year, with_choices=True)
        list_ref = '=班別選項'

        for mon in range(1, 13):
            base.Copy(wb.Sheets('選項'))
            ws = wb.Sheets(wb.Sheets('選項').Index - 1)
            ws.Name = '%d%02d' % (year, mon)
            ws.Range('A1').Value = year
            ws.Range('C1').Value = mon
            ws.Range('AA1').ClearContents()                       # 月休天數每月不同
            ws.Range('B4').Formula = '=DATE($A$1+1911,$C$1,1)'
            ws.Range('B2:AD3').UnMerge()                          # 上方備註列（不動 AE1:AH2「正式版」）
            ws.Range('B2:AD3').ClearContents()
            ws.Range('AE3:AF3').ClearContents()
            for addr in ('B2:AD3', 'AE3:AF3'):                    # 來源月份備註的框線
                for b in (7, 8, 9, 10, 11, 12):                   # 左、上、下、右、內直、內橫
                    ws.Range(addr).Borders(b).LineStyle = XL_NONE
            top = ws.Range('A4:AH4').Borders(8)                   # 表格上緣（和第 3 列的底線是同一條）要補回中粗線
            top.LineStyle, top.Weight = 1, -4138
            ws.Range('A%d:AH%d' % (last + 2, last + 5)).ClearContents()   # 表格下方的字

            area = ws.Range(area_addr)
            area.ClearContents()
            area.NumberFormat = '@'
            area.Font.Size = 14                                   # 來源月份有幾格是 12 號字
            area.ShrinkToFit = False
            area.WrapText = True
            area.Interior.Pattern = XL_NONE
            area.FormatConditions.Delete()
            fc = area.FormatConditions.Add(XL_EXPRESSION, None, '=B$4=""')
            fc.Interior.Color = DARK
            fc = area.FormatConditions.Add(XL_EXPRESSION, None, '=LEFT(B6,1)="▲"')
            fc.Font.Color = RED
            for code, (bg, fg) in colors.items():
                fc = area.FormatConditions.Add(XL_CELL_VALUE, XL_EQUAL, '="%s"' % code)
                fc.Interior.Color = bg
                if fg is not None:
                    fc.Font.Color = fg

            header_colors(ws)

            # 星期日預先填 off
            for d in range(1, 32):
                try:
                    day = datetime.date(year + 1911, mon, d)
                except ValueError:
                    break
                if day.weekday() == 6:
                    ws.Range(ws.Cells(6, 1 + d), ws.Cells(last, 1 + d)).Value = 'off'

            area.Validation.Delete()
            area.Validation.Add(XL_VALIDATE_LIST, XL_ALERT_WARNING, XL_BETWEEN, list_ref)
            v = area.Validation
            v.IgnoreBlank = True
            v.InCellDropdown = True
            v.ShowError = True
            v.ErrorTitle = '不在清單裡的寫法'
            v.ErrorMessage = ('這個寫法不在下拉選單裡，系統和加班費程式可能讀不懂。\n'
                              '・打錯了：按「否」重打，或用下拉選單選。\n'
                              '・支援人員（例如 7-5 換行 名字）或特殊備註：按「是」保留。\n'
                              '・開門班請用下拉選單選「▲7-5」（會自動換行）。')
            ws.PageSetup.PrintArea = '$A$1:$AH$%d' % (last + 1)
            ws.Activate()
            win = xl.ActiveWindow
            win.FreezePanes = False
            win.ScrollRow, win.ScrollColumn = 1, 1
            win.SplitColumn, win.SplitRow = 1, 5
            win.FreezePanes = True                                # 往下、往右捲都看得到日期、星期、姓名
            ws.Range('B6').Select()

        for name in olds:
            wb.Worksheets(name).Delete()
        wb.Worksheets(1).Activate()
        wb.Worksheets(1).Range('B6').Select()
        xl.CalculateFull()
        wb.SaveAs(out, XLSX)
        print('已產生', out)
        print('人員列 6–%d、顏色規則 %s' % (last, sorted(colors)))
    finally:
        wb.Close(False)
        xl.Quit()


if __name__ == '__main__':
    main()
