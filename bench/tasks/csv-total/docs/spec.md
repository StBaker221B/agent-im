# CSV total

`totalAmount(text)` 接收带表头的 CSV，返回所有数据行 `amount` 列之和。

- 支持 CRLF。
- 忽略空行。
- 第一行是表头，不能被计入。
- 示例：`name,amount\na,10\nb,20\n` → `30`。
