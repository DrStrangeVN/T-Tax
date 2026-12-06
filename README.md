<div align="center">

# T-Tax

**Self-Hosted & Cross-Platform AI Accounting, Vietnam E-Invoice Auditing (TT78 / NĐ 70/2025) & Minimal Specular Liquid Glass Desktop Suite**

[![macOS & Windows Build](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Docker-0071E3?style=flat-square)](#)
[![License: MIT](https://img.shields.io/badge/license-MIT-34D399?style=flat-square)](LICENSE)

</div>

T-Tax kế thừa toàn bộ bộ tính năng tự động hóa chứng từ AI của [`vas3k/TaxHacker`](https://github.com/vas3k/TaxHacker) và tái kiến trúc chuyên sâu cho **nghiệp vụ kế toán & hóa đơn điện tử Việt Nam (2025–2026)** trên giao diện **Minimal Specular Liquid Glass** (macOS Vibrancy + Windows 11 Mica + Web/Docker SPA).

---

## Tính năng cốt lõi

### 1. Bóc tách 3 tầng — Không phụ thuộc Ghostscript hay PostgreSQL
- **Tier 0 — XML Deterministic (`0ms`, `100%` chính xác):** Parse hóa đơn điện tử chuẩn **QĐ 1450/QĐ-TCT & QĐ 1510/QĐ-TCT** (TT 78/2021, TT 32/2025, NĐ 70/2025 — bao gồm hóa đơn máy tính tiền `M`, `CCCDan`, `MDVQHNSach`). Giữ nguyên số `0` đầu của **Mã số thuế** và **Số hóa đơn**.
- **Xác thực chữ ký số & Kiểm toán số học:** Kiểm tra `<ds:Signature>` (`XMLDSig`) kèm thông tin CA Việt Nam, kiểm tra chéo từng dòng hàng (`SL × ĐG − CK`), kiểm tra tổng cộng, phát hiện hóa đơn trùng (`uniqueKey`), cảnh báo ngưỡng thanh toán không dùng tiền mặt và tra cứu rủi ro MST.
- **Tier 1 & 2 — PDF Text & Vision LLM (`Vercel AI SDK`):** Tự render PDF bằng `pdfjs-dist` + `@napi-rs/canvas` + `sharp` (không cần cài Ghostscript/GraphicsMagick). Hỗ trợ fallback đa nhà cung cấp **Google Gemini, OpenAI, Anthropic Claude, Mistral AI**, hoặc **Local LLM OpenAI-compatible** (Ollama, LM Studio, vLLM, OpenRouter).
- **Zero-Hallucination Provenance:** Mọi trường trích xuất gắn badge độ tin cậy (`XML 100%` / `AI 92%` / `Kiểm tra`); trường không đọc được giữ `null` kèm cảnh báo, tuyệt đối không bịa `0`.
- **Item Splitting:** Tách 1 hóa đơn nhiều dòng thành nhiều giao dịch riêng lẻ hoặc giữ nguyên kèm chi tiết mặt hàng.

### 2. Kế toán Việt Nam (TT 99/2025 · TT 200 · TT 133 · Hộ kinh doanh 2026)
- **Đa Công ty / Đa MST:** Chuyển đổi nhanh nhiều mã số thuế & chế độ kế toán (`TT99_2025`, `TT200_2014`, `TT133_2016`, `HKD_2026`) trong cùng một ứng dụng.
- **Tự động định khoản Nợ/Có:** Sinh bút toán kép cân bằng (`∑Nợ === ∑Có`) theo danh mục, đối tác và hình thức thanh toán.
- **Đối chiếu sao kê ngân hàng 3 bên:** Nạp sao kê CSV/XLSX (VCB, TCB, MB, BIDV, ACB, VPBank...) và tự khớp theo số tiền, số hóa đơn, MST và ngày chứng từ.
- **Bảng kê Thuế GTGT & Sổ HKD:** Tổng hợp theo từng thuế suất (`0%`, `5%`, `8%`, `10%`, `KCT`, `KKKNT`) và sổ doanh thu/chi phí S1/S2-HKD.

### 3. Chuyển đổi & Xuất dữ liệu chuẩn Việt Nam
- **Built-in iTaxViewer & Batch XML → PDF:** Xem bản thể hiện hóa đơn chuẩn từ XML và chuyển đổi hàng loạt sang A4 PDF.
- **Xuất Excel chuyên dụng:** Bảng kê Mua vào / Bán ra **HTKK** (cột MST & Số HĐ ép định dạng Text giữ số `0`, sẵn công thức `SUM`), mẫu Import **MISA SME / AMIS**, mẫu **Fast / Bravo**, **CSV + ZIP chứng từ gốc** (chuẩn hóa tên file ASCII không dấu chống lỗi macOS NFD ↔ Windows NFC).
- **Sao lưu & Phục hồi Toàn bộ (`.zip`):** Đóng gói cả SQLite database lẫn kho chứng từ `vault/` vào một tệp ZIP duy nhất.

### 4. Hệ sinh thái Mini-Apps & Multi-Currency
- **Giám sát Email (IMAP Auto-Sync):** Tự động tải XML/PDF/ZIP từ Gmail, Outlook, iCloud, Yahoo, Fastmail, Custom IMAP; lưu mật khẩu qua macOS Keychain / Windows DPAPI.
- **Trình tạo Hóa đơn & VietQR NAPAS 247:** Xuất hóa đơn PDF mẫu VN / EN / DE tích hợp mã QR thanh toán VietQR tự động.
- **Đồng bộ Cổng HĐĐT Tổng cục Thuế (`hoadondientu.gdt.gov.vn`):** Tích hợp modal CAPTCHA SVG để người dùng nhập trực tiếp và kéo hàng loạt XML về sổ.
- **Đa tiền tệ & Crypto:** Hỗ trợ 50+ tiền tệ phổ biến & Crypto kèm tra cứu tỷ giá lịch sử (Vietcombank / currency-api / frankfurter).

---

## Cài đặt & Phát triển (Local Development)

Yêu cầu: **Node.js >= 22**, **pnpm >= 12**.

```bash
# Cài đặt toàn bộ workspace
pnpm install

# Build các thư viện lõi & chạy ứng dụng Desktop trên macOS / Windows
pnpm build
pnpm dev

# Chạy bộ kiểm thử tự động & kiểm tra kiểu TypeScript
pnpm typecheck
pnpm test
pnpm test:e2e:mac
```

### Đóng gói Desktop (macOS `.dmg`/`.zip` & Windows `.exe`)

```bash
# Đóng gói cho macOS (arm64 + x64)
pnpm dist:mac

# Đóng gói cho Windows (NSIS installer + Portable x64)
pnpm dist:win
```

### Chạy chế độ Web / Docker Self-Hosted

```bash
cd apps/web
docker compose up -d --build
# Truy cập http://localhost:7331
```

---

## Kiến trúc Monorepo

- `packages/core`: Logic nghiệp vụ thuần TypeScript (XML parser QĐ 1450/1510, XMLDSig, Audit, AI pipeline, PDF renderer, VAS Auto-Posting, Exporters HTKK/MISA/VietQR, IMAP sync, GDT client).
- `packages/db`: Drizzle ORM SQLite (WAL + FTS5 full-text search), Vault lưu trữ theo SHA-256, Backup/Restore ZIP, ứng dụng `TTaxService`.
- `packages/ui`: Giao diện React 19 + Tailwind CSS v4 theo chuẩn **Minimal Specular Liquid Glass** dùng chung cho Desktop IPC & Web HTTP.
- `apps/desktop`: Vỏ Electron 45 (macOS Vibrancy `under-window` + Tray Popover `364px`, Windows 11 Mica, `safeStorage`, Chromium `printToPDF`).
- `apps/web`: Máy chủ Hono API + Static SPA + Dockerfile.

---

## Bản quyền & Ghi nhận

Phát hành theo giấy phép **MIT** ([LICENSE](LICENSE)). Xem [NOTICE](NOTICE) để biết chi tiết ghi nhận dự án gốc `vas3k/TaxHacker` và các chuẩn dữ liệu hóa đơn điện tử Việt Nam.


## Nâng cấp 0.3.0

- **Quyết toán Thuế TNDN Mẫu `03/TNDN` & Xuất XML HTKK 5.x (`maTKhai=892`):** Tự động lấy Lợi nhuận kế toán trước thuế `[A1]` từ `B02-DN [50]`, tự bóc tách danh sách **Chi phí không được trừ `[B4]`** (tiền mặt vượt ngưỡng 5tr/20tr, danh mục không được trừ, MST rủi ro, lỗi tuân thủ), hỗ trợ thuế suất 20% / 17% / 15% (Luật Thuế TNDN 67/2025), chuyển lỗ `[C3a]`, kiểm tra **quy tắc tạm nộp 80% 4 quý (NĐ 91/2022)**, xuất XML `03_TNDN_*.xml` và Excel 2 sheet (`03/TNDN` + `Bảng kê B4`).
- **Tờ khai Hộ kinh doanh `01/CNKD` & Lộ trình Bỏ thuế khoán 2026:** Tính đầy đủ chỉ tiêu `[28]`–`[32]` theo 4 nhóm ngành nghề (TT 40/2021, tự tách nhiều ngành từ sổ `S1-DT-*`), tổng hợp **Phụ lục chi phí `01-2/BK-HĐKD`**, thanh theo dõi trực quan **Ngưỡng miễn thuế 500 triệu/năm** và **Ngưỡng bắt buộc HĐĐT Máy tính tiền 1 tỷ/năm (NĐ 70/2025)**, xuất **XML `01/CNKD` (`maTKhai=473`)** và sổ Excel 3 sheet (`S1-HKD` + `S2-HKD` + `01/CNKD`).
- **Đối chiếu 3 bên Cổng HĐĐT Tổng cục Thuế ↔ Sổ cái (Online & Offline):** Đối chiếu trực tiếp danh sách truy vấn từ `hoadondientu.gdt.gov.vn` hoặc nạp tệp Excel/CSV xuất từ Cổng Thuế để phát hiện ngay hóa đơn thiếu trên sổ, hóa đơn không tồn tại trên GDT, lệch tiền/VAT và hóa đơn đã bị hủy/thay thế/điều chỉnh (`tthai=4/5/6`), xuất báo cáo chênh lệch Excel.
- **Đối chiếu Sao kê thông minh & Kiểm toán Thuế chuyên sâu:** Nhận diện thanh toán gộp 1-N (1 lệnh chuyển khoản cho nhiều hóa đơn cùng NCC), phân loại nhanh phí NH/lãi tiền gửi/nộp thuế NSNN/chi lương, nút **Tự động khớp ≥85%** một chạm (tôn trọng khóa sổ), xuất Biên bản đối chiếu sao kê Excel, cùng 3 quy tắc kiểm toán mới: phát hiện **tách hóa đơn tiền mặt cùng ngày vượt ngưỡng** (Điều 26 NĐ 181/2025), lệch thuế suất GTGT và ngày chứng từ tương lai.
- **MCP v0.3.0 (20 tools, 9 resources, 6 prompts) + AI Copilot:** Bổ sung `ttax_get_cit_declaration_03`, `ttax_get_hkd_declaration_01_cnkd`, tích hợp vào T-Tax AI Copilot với đầy đủ Desktop IPC & Web HTTP parity.

## Nâng cấp 0.2.0

- **Trọn bộ Báo cáo Tài chính chuẩn VAS (`B02-DN`, `B01-DN` & `B03-DN` phương pháp trực tiếp):** Tự động lập Báo cáo Kết quả Kinh doanh, Bảng Cân đối Kế toán và Báo cáo Lưu chuyển Tiền tệ trực tiếp (TT 99/2025, TT 200, TT 133, HKD 2026) kèm so sánh Kỳ này vs Kỳ trước (`% Biến động`), đối chiếu Tiền cuối kỳ B03-DN khớp tuyệt đối với B01-DN `[110]`, kiểm chứng cân đối `Tài sản = Nguồn vốn` và xuất Excel 4 sheet (`B02-DN` + `B01-DN` + `B03-DN` + `CĐTK`).
- **Kết chuyển cuối kỳ TK 911 chuẩn xác (kể cả số dư đảo/âm):** Tách riêng bút toán trích thuế TNDN 20% (`Nợ 821 / Có 3334`, `postedBy: "cit_accrual"`) khỏi bút toán kết chuyển 911 để B02-DN `[51]`/`[60]` khớp tuyệt đối với B01-DN `3334`/`421` sau khi kết chuyển; xử lý cả số dư đảo/điều chỉnh âm trên toàn bộ TK đầu 5–8 về `0` sạch sẽ, chống kết chuyển trùng và kiểm soát khóa sổ.
- **Tờ khai Thuế GTGT Mẫu 01/GTGT & Xuất XML HTKK 5.x (`01_GTGT_*.xml`):** Tính trực tiếp chỉ tiêu `[21]`–`[43]`, bổ sung `<kyKKhaiTuNgay>`/`<kyKKhaiDenNgay>` (`DD/MM/YYYY`), tùy chọn loại thuế GTGT đầu vào tiền mặt vượt ngưỡng khỏi `[25]`, hỗ trợ điều chỉnh `[37]`/`[38]`, tách rõ phụ lục chi tiết giảm thuế 8% (thuế giảm 2%), xuất XML nạp thẳng HTKK 5.x.
- **Sổ sách Kế toán & Radar Pháp lý Top 1:** Bổ sung **Lịch Hạn nộp Thuế Việt Nam** (01/GTGT tháng/quý, tạm nộp TNDN quý, quyết toán năm 31/03) & **Sức khỏe Sổ sách** trên Dashboard; xuất nhanh **Sổ Nhật ký chung (`S03a-DN`)**, **Sổ Quỹ Tiền mặt (`S07-DN`)** và **Sổ Tiền gửi Ngân hàng (`S08-DN`)** chuẩn Excel với đầy đủ Desktop IPC & Web HTTP parity.
- **MCP v2 (18 tools) + Hiệu năng & Thiết kế Option 01:** Nâng cấp tool `ttax_get_financial_statements` (gồm B03-DN & so sánh kỳ) và `ttax_get_vat_declaration_01` (`[25]`/`[37]`/`[38]`), tăng tốc `getTrialBalance` bằng SQL `GROUP BY` + composite indexes và đồng bộ hệ màu Option 01 Cupertino Liquid Monolith (Emerald Studio Finance).

## Nâng cấp 0.1.1

- Backup v2 lưu toàn bộ 23 bảng thuộc workspace; hai bảng cache tỷ giá/pháp lý dùng chung không thuộc bản sao lưu workspace. Đọc được ZIP v1. Credential kết nối không đi vào ZIP; cấu hình lại kết nối sau khi phục hồi trên máy khác. Restore không ghi đè workspace đã khóa sổ và kiểm tra quan hệ/tệp trước khi commit.
- Ngưỡng thanh toán không dùng tiền mặt tự động theo ngày chứng từ: trước 01/07/2025 là 20 triệu VND, từ ngày đó là 5 triệu VND. Trong Cài đặt → Công ty & Chế độ KT, để trống ngưỡng để tự động hoặc bấm Lưu ngưỡng để dùng giá trị tùy chỉnh.
- Bộ chuyển đổi có PDF / Ảnh → Văn bản / Markdown: ưu tiên lớp chữ PDF, OCR những trang thiếu chữ qua nhà cung cấp AI đã cấu hình. Có sao chép, tải TXT/MD và hủy tác vụ. Kiểm tra lại số liệu OCR trước khi hạch toán.
- Hộp thư chứng từ hỗ trợ J/K chuyển chứng từ, A duyệt, S tách dòng, R phân tích lại; phím chữ chỉ hoạt động ngoài ô nhập liệu.

### Truy cập Web/Docker

Đặt `TTAX_WEB_TOKEN` trong môi trường máy chủ hoặc `.env` của Docker Compose để yêu cầu đăng nhập. Token bảo vệ RPC, tài liệu gốc, mọi endpoint xuất báo cáo và backup. Trình duyệt dùng phiên HttpOnly 12 giờ; API dùng `Authorization: Bearer <token>`.

`/mcp` dùng `TTAX_MCP_TOKEN`, hoặc dùng `TTAX_WEB_TOKEN` khi chưa cấu hình token MCP riêng. Mặc định chỉ chấp nhận Host localhost; triển khai qua hostname khác cần cấu hình rõ `TTAX_MCP_ALLOW_REMOTE=1`. API key AI chỉ hiển thị dấu che; lưu lại dấu che giữ nguyên khóa và nút Test dùng khóa phía máy chủ.

`TTAX_SECRET` là tùy chọn; khi bỏ trống, Web tự sinh khóa mã hóa riêng trong volume dữ liệu với quyền 0600. Không có khóa mặc định dùng chung. Giữ tệp khóa cùng bản sao lưu bảo mật ở cấp máy chủ để giải mã credential hiện có.

Web xuất Excel/ZIP trực tiếp qua tải tệp. In PDF bằng Chromium và đường dẫn tệp hệ thống cần Desktop; giao diện và RPC báo rõ giới hạn này.
