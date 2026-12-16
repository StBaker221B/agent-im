# Date window

`filterByWindow(rows, start, end)` 返回 `date` 落在 `[start, end]` 内的行，保持原有顺序。

- `start` / `end` 是 `YYYY-MM-DD`，窗口**两端都包含**（闭区间）。
- `row.date` 可以是 `YYYY-MM-DD` 或 ISO 时间戳；只按前 10 位的日历日比较，不做时区换算。
- `date` 缺失或不是 `YYYY-MM-DD` 开头的行直接跳过。
- 示例：`filterByWindow([{ date: "2024-03-01" }, { date: "2024-03-04" }], "2024-03-01", "2024-03-03")` 只保留第一行。
- 测试就是契约，不要改测试来让它通过。
