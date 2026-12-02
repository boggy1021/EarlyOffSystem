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
- 下拉選單（CHOICES）：清單以外的字跳警告但可以保留（支援人員「7-5↵名字」這類）。
  ▲ 開門班用一行「▲7-5」（本系統與加班費程式 2026-12-03 起都讀得懂）。
- 手動上的底色清掉，改成依內容自動上色（off 灰色、E 等沿用原本條件式格式的顏色）；
  當月沒有的日期（例如 2 月 29–31 日）整欄深灰。
"""
import os
import re
import sys

import win32com.client as win32

# 和 test/shift.test.js「116 年排班表下拉選單」的清單相同（兩個程式都讀得懂）
CHOICES = ['7-5', '7-3', 'E', 'off', '▲7-5', '▲7-3', '▲7-1', '7-1', '11-6', '11-5',
           "10'-6'", "10'-7'", "10'-7", "10'-8", '消RO 11-6', "消RO 11-7'", 'V']

XL_VALIDATE_LIST, XL_ALERT_WARNING, XL_BETWEEN = 3, 2, 1
XL_CELL_VALUE, XL_EXPRESSION, XL_EQUAL = 1, 2, 3
XL_NONE = -4142
XLSX = 51
GRAY = 0xD9D9D9          # off（和原本手動上的灰色相同）
DARK = 0xA6A6A6          # 當月沒有的日期


def rgb(r, g, b):
    return r + g * 256 + b * 65536   # Excel 的顏色是 BGR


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
        colors['off'] = (GRAY, None)

        for mon in range(1, 13):
            base.Copy(None, wb.Sheets(wb.Sheets.Count))
            ws = wb.Sheets(wb.Sheets.Count)
            ws.Name = '%d%02d' % (year, mon)
            ws.Range('A1').Value = year
            ws.Range('C1').Value = mon
            ws.Range('AA1').ClearContents()                       # 月休天數每月不同
            ws.Range('B4').Formula = '=DATE($A$1+1911,$C$1,1)'
            ws.Range('B2:AD3').UnMerge()                          # 上方備註列（不動 AE1:AH2「正式版」）
            ws.Range('B2:AD3').ClearContents()
            ws.Range('AE3:AF3').ClearContents()
            ws.Range('A%d:AH%d' % (last + 2, last + 5)).ClearContents()   # 表格下方的字

            area = ws.Range(area_addr)
            area.ClearContents()
            area.NumberFormat = '@'
            area.WrapText = True
            area.Interior.Pattern = XL_NONE
            area.FormatConditions.Delete()
            fc = area.FormatConditions.Add(XL_EXPRESSION, None, '=B$4=""')
            fc.Interior.Color = DARK
            for code, (bg, fg) in colors.items():
                for text in ([code, '▲' + code] if code[:1].isdigit() else [code]):
                    fc = area.FormatConditions.Add(XL_CELL_VALUE, XL_EQUAL, '="%s"' % text)
                    fc.Interior.Color = bg
                    if fg is not None:
                        fc.Font.Color = fg

            area.Validation.Delete()
            area.Validation.Add(XL_VALIDATE_LIST, XL_ALERT_WARNING, XL_BETWEEN, ','.join(CHOICES))
            v = area.Validation
            v.IgnoreBlank = True
            v.InCellDropdown = True
            v.ShowError = True
            v.ErrorTitle = '不在清單裡的寫法'
            v.ErrorMessage = ('這個寫法不在下拉選單裡，系統和加班費程式可能讀不懂。\n'
                              '・打錯了：按「否」重打，或用下拉選單選。\n'
                              '・支援人員（例如 7-5 換行 名字）或特殊備註：按「是」保留。\n'
                              '・開門班請選「▲7-5」這類一行的寫法。')
            ws.PageSetup.PrintArea = '$A$1:$AH$%d' % (last + 1)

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
