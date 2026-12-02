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
- 下拉選單（CHOICES，放在隱藏的「選項」工作表，要加班別就在那裡加一列）：清單以外的字跳警告但可以保留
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
XL_SHEET_HIDDEN = 0


def rgb(r, g, b):
    return r + g * 256 + b * 65536   # Excel 的顏色是 BGR


PURPLE = rgb(222, 205, 240)
ORANGE = rgb(248, 203, 173)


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

        # 下拉選項放在隱藏工作表（選項可以含換行；以後要加班別在這裡加一列）
        opt = wb.Worksheets.Add(None, wb.Sheets(wb.Sheets.Count))
        opt.Name = '選項'
        opt.Range('A1:A%d' % len(CHOICES)).NumberFormat = '@'
        for i, c in enumerate(CHOICES, 1):
            opt.Cells(i, 1).Value = c
        opt.Range('C1').Value = '班別格子的下拉選單＝A 欄。要新增選項：在 A 欄最後加一列，再到各月份「資料驗證」把範圍延長。'
        list_ref = '=選項!$A$1:$A$%d' % len(CHOICES)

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
            ws.Range('A%d:AH%d' % (last + 2, last + 5)).ClearContents()   # 表格下方的字

            area = ws.Range(area_addr)
            area.ClearContents()
            area.NumberFormat = '@'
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

            # 表頭的週末紅字原本是手動塗的（照來源月份），改成依日期自動：週六、週日紅字
            head = ws.Range('B4:AF5')
            head.Font.ColorIndex = -4105                          # 自動（黑）
            head.FormatConditions.Delete()
            fc = head.FormatConditions.Add(XL_EXPRESSION, None, '=AND(B$4<>"",WEEKDAY(B$4,2)>=6)')
            fc.Font.Color = RED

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
        opt.Visible = XL_SHEET_HIDDEN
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
