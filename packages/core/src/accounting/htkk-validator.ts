import { XMLParser, XMLValidator } from "fast-xml-parser"

export type HtkkFormCode = "01/GTGT" | "03/TNDN" | "01/CNKD" | "05/QTT-TNCN" | "05/KK-TNCN"

export interface HtkkValidationIssue {
  code: string
  field: string
  message: string
}

export interface HtkkValidationReport {
  valid: boolean
  formCode: string
  maTKhai?: string
  taxCode?: string
  period?: string
  periodFromDmy?: string
  periodToDmy?: string
  errors: HtkkValidationIssue[]
  warnings: HtkkValidationIssue[]
}

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  removeNSPrefix: true,
  parseTagValue: false,
  trimValues: true
})

const FORM_TO_MATKHAI: Record<HtkkFormCode, string> = {
  "01/GTGT": "842",
  "03/TNDN": "892",
  "01/CNKD": "473",
  "05/KK-TNCN": "894",
  "05/QTT-TNCN": "895"
}

const MATKHAI_TO_FORM: Record<string, HtkkFormCode> = {
  "842": "01/GTGT",
  "892": "03/TNDN",
  "473": "01/CNKD",
  "894": "05/KK-TNCN",
  "895": "05/QTT-TNCN"
}

function asObj(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

function getStr(node: Record<string, unknown> | undefined, key: string): string | undefined {
  if (!node) return undefined
  const v = node[key]
  if (v === undefined || v === null) return undefined
  if (typeof v === "object") {
    const t = (v as Record<string, unknown>)["#text"]
    return t === undefined || t === null ? undefined : String(t).trim()
  }
  const s = String(v).trim()
  return s === "" ? undefined : s
}

function isValidDmyDate(value: string): boolean {
  const m = value.match(/^(\d{2})\/(\d{2})\/(\d{4})$/)
  if (!m) return false
  const day = Number(m[1])
  const month = Number(m[2])
  const year = Number(m[3])
  if (month < 1 || month > 12 || day < 1 || day > 31 || year < 2000 || year > 2100) return false
  const dt = new Date(Date.UTC(year, month - 1, day))
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day
}

function checkIntTag(
  node: Record<string, unknown>,
  tag: string,
  errors: HtkkValidationIssue[],
  allowNegative = false
): number | null {
  const raw = getStr(node, tag)
  if (raw === undefined) return null
  if (!/^-?\d+$/.test(raw)) {
    errors.push({
      code: "INVALID_INTEGER",
      field: tag,
      message: `Chỉ tiêu <${tag}> phải là số nguyên hợp lệ, nhận được "${raw}".`
    })
    return null
  }
  const num = Number(raw)
  if (!allowNegative && num < 0) {
    errors.push({
      code: "NEGATIVE_DISALLOWED",
      field: tag,
      message: `Chỉ tiêu <${tag}> không được âm (${raw}).`
    })
  }
  return num
}

/**
 * Validates HTKK 5.x XML structure, required headers, tax code/date formats, and form-specific arithmetic invariants.
 */
export function validateHtkkXml(xml: string, expectedFormCode?: HtkkFormCode): HtkkValidationReport {
  const errors: HtkkValidationIssue[] = []
  const warnings: HtkkValidationIssue[] = []
  const cleaned = String(xml ?? "").replace(/^\uFEFF/, "").trim()

  if (!cleaned.startsWith("<")) {
    return {
      valid: false,
      formCode: expectedFormCode ?? "unknown",
      errors: [{ code: "NOT_XML", field: "root", message: "Nội dung không phải XML hợp lệ." }],
      warnings
    }
  }

  if (/<!DOCTYPE|<!ENTITY/i.test(cleaned)) {
    return {
      valid: false,
      formCode: expectedFormCode ?? "unknown",
      errors: [{ code: "FORBIDDEN_DTD", field: "root", message: "XML chứa DTD/ENTITY không được phép." }],
      warnings
    }
  }

  if (/>\s*(?:NaN|Infinity|-Infinity|undefined)\s*</.test(cleaned)) {
    errors.push({
      code: "INVALID_LITERAL",
      field: "body",
      message: "Phát hiện giá trị lỗi NaN/Infinity/undefined trong thẻ XML."
    })
  }

  const check = XMLValidator.validate(cleaned)
  if (check !== true) {
    const msg = typeof check === "object" && check.err ? check.err.msg : "XML không đúng cú pháp."
    return {
      valid: false,
      formCode: expectedFormCode ?? "unknown",
      errors: [{ code: "MALFORMED_XML", field: "root", message: msg }],
      warnings
    }
  }

  const doc = asObj(xmlParser.parse(cleaned))
  const hso = asObj(doc?.["HSoThueDTu"])
  if (!hso) {
    return {
      valid: false,
      formCode: expectedFormCode ?? "unknown",
      errors: [{ code: "MISSING_ROOT", field: "HSoThueDTu", message: "Thiếu thẻ gốc <HSoThueDTu> chuẩn HTKK 5.x." }],
      warnings
    }
  }

  const khaiThue = asObj(hso["HSoKhaiThue"])
  const ttinChung = asObj(khaiThue?.["TTinChung"])
  const ttinTKhai = asObj(ttinChung?.["TTinTKhaiThue"])
  const tkhai = asObj(ttinTKhai?.["TKhaiThue"])
  const nnt = asObj(ttinTKhai?.["NNT"])
  const ctieu = asObj(khaiThue?.["CTieuTKhaiChinh"])

  if (!khaiThue) errors.push({ code: "MISSING_TAG", field: "HSoKhaiThue", message: "Thiếu thẻ <HSoKhaiThue>." })
  if (!tkhai) errors.push({ code: "MISSING_TAG", field: "TKhaiThue", message: "Thiếu thẻ <TKhaiThue>." })
  if (!nnt) errors.push({ code: "MISSING_TAG", field: "NNT", message: "Thiếu thông tin người nộp thuế <NNT>." })
  if (!ctieu) errors.push({ code: "MISSING_TAG", field: "CTieuTKhaiChinh", message: "Thiếu khối chỉ tiêu chính <CTieuTKhaiChinh>." })

  const maTKhai = getStr(tkhai, "maTKhai")
  const tenTKhai = getStr(tkhai, "tenTKhai")
  const detectedForm: string = expectedFormCode ?? (maTKhai ? (MATKHAI_TO_FORM[maTKhai] ?? maTKhai) : "unknown")

  if (!maTKhai) {
    errors.push({ code: "MISSING_TAG", field: "maTKhai", message: "Thiếu mã tờ khai <maTKhai>." })
  } else if (expectedFormCode && FORM_TO_MATKHAI[expectedFormCode] !== maTKhai) {
    errors.push({
      code: "FORM_CODE_MISMATCH",
      field: "maTKhai",
      message: `Mã tờ khai <maTKhai> là "${maTKhai}", không khớp mẫu ${expectedFormCode} (cần "${FORM_TO_MATKHAI[expectedFormCode]}").`
    })
  }
  if (!tenTKhai) warnings.push({ code: "MISSING_LABEL", field: "tenTKhai", message: "Thiếu tên tờ khai <tenTKhai>." })

  const kyBlock = asObj(tkhai?.["KyKKhaiThue"])
  const kieuKy = getStr(kyBlock, "kieuKy")
  const kyKKhai = getStr(kyBlock, "kyKKhai")
  const periodFromDmy = getStr(kyBlock, "kyKKhaiTuNgay")
  const periodToDmy = getStr(kyBlock, "kyKKhaiDenNgay")

  if (!kieuKy || !["M", "Q", "Y", "D"].includes(kieuKy)) {
    errors.push({ code: "INVALID_PERIOD_TYPE", field: "kieuKy", message: `Kiểu kỳ <kieuKy> không hợp lệ ("${kieuKy ?? ""}").` })
  }
  if (!kyKKhai || !/^(?:Q[1-4]\/\d{4}|(?:0[1-9]|1[0-2])\/\d{4}|\d{4})$/.test(kyKKhai)) {
    errors.push({ code: "INVALID_PERIOD", field: "kyKKhai", message: `Kỳ kê khai <kyKKhai> sai định dạng ("${kyKKhai ?? ""}").` })
  }
  if (!periodFromDmy || !isValidDmyDate(periodFromDmy)) {
    errors.push({ code: "INVALID_DATE", field: "kyKKhaiTuNgay", message: `Ngày bắt đầu kỳ phải có dạng DD/MM/YYYY ("${periodFromDmy ?? ""}").` })
  }
  if (!periodToDmy || !isValidDmyDate(periodToDmy)) {
    errors.push({ code: "INVALID_DATE", field: "kyKKhaiDenNgay", message: `Ngày kết thúc kỳ phải có dạng DD/MM/YYYY ("${periodToDmy ?? ""}").` })
  }

  const taxCode = getStr(nnt, "mst")
  const nntName = getStr(nnt, "tenNNT")
  if (!taxCode || !/^\d{10}(?:-\d{3})?$/.test(taxCode)) {
    errors.push({ code: "INVALID_MST", field: "mst", message: `Mã số thuế <mst> không đúng chuẩn 10/13 số ("${taxCode ?? ""}").` })
  }
  if (!nntName) {
    errors.push({ code: "MISSING_TAG", field: "tenNNT", message: "Thiếu tên người nộp thuế <tenNNT>." })
  }

  if (ctieu) {
    if (detectedForm === "01/GTGT" || maTKhai === "842") {
      const muaVao = asObj(ctieu["GiaTriVaThueGTGTHHDVMuaVao"]) ?? {}
      const bra = asObj(ctieu["HHDVBRaChiuThueGTGT"]) ?? {}
      const ts5 = asObj(ctieu["HHDVBRaChiuTSuat5"]) ?? {}
      const ts10 = asObj(ctieu["HHDVBRaChiuTSuat10"]) ?? {}
      const tongBra = asObj(ctieu["TongDThuVaThueGTGTHHDVBRa"]) ?? {}

      checkIntTag(ctieu, "ct22", errors, false)
      checkIntTag(muaVao, "ct23", errors, false)
      checkIntTag(muaVao, "ct24", errors, false)
      checkIntTag(ctieu, "ct25", errors, false)
      checkIntTag(ctieu, "ct26", errors, false)
      const ct27 = checkIntTag(bra, "ct27", errors, false)
      const ct28 = checkIntTag(bra, "ct28", errors, false)
      const ct29 = checkIntTag(ctieu, "ct29", errors, false)
      const ct30 = checkIntTag(ts5, "ct30", errors, false)
      const ct31 = checkIntTag(ts5, "ct31", errors, false)
      const ct32 = checkIntTag(ts10, "ct32", errors, false)
      const ct33 = checkIntTag(ts10, "ct33", errors, false)
      checkIntTag(ctieu, "ct32a", errors, false)
      checkIntTag(tongBra, "ct34", errors, false)
      checkIntTag(tongBra, "ct35", errors, false)
      checkIntTag(ctieu, "ct36", errors, true)
      checkIntTag(ctieu, "ct37", errors, false)
      checkIntTag(ctieu, "ct38", errors, false)
      const ct40a = checkIntTag(ctieu, "ct40a", errors, false)
      const ct40b = checkIntTag(ctieu, "ct40b", errors, false) ?? 0
      const ct40 = checkIntTag(ctieu, "ct40", errors, false)
      checkIntTag(ctieu, "ct41", errors, false)
      checkIntTag(ctieu, "ct43", errors, false)

      if (ct27 !== null && ct29 !== null && ct30 !== null && ct32 !== null) {
        if (Math.abs(ct27 - (ct29 + ct30 + ct32)) > 2) {
          warnings.push({
            code: "VAT_SUM_MISMATCH",
            field: "ct27",
            message: `Chỉ tiêu [27] (${ct27}) lệch với [29]+[30]+[32] (${ct29 + ct30 + ct32}).`
          })
        }
      }
      if (ct28 !== null && ct31 !== null && ct33 !== null) {
        if (Math.abs(ct28 - (ct31 + ct33)) > 2) {
          warnings.push({
            code: "VAT_SUM_MISMATCH",
            field: "ct28",
            message: `Chỉ tiêu [28] (${ct28}) lệch với [31]+[33] (${ct31 + ct33}).`
          })
        }
      }
      if (ct40 !== null && ct40a !== null && Math.abs(ct40 - Math.max(0, ct40a - ct40b)) > 2) {
        errors.push({
          code: "VAT_CT40_MISMATCH",
          field: "ct40",
          message: `Chỉ tiêu [40] (${ct40}) không khớp [40a]-[40b] (${Math.max(0, ct40a - ct40b)}).`
        })
      }
    } else if (detectedForm === "03/TNDN" || maTKhai === "892") {
      checkIntTag(ctieu, "a1", errors, true)
      checkIntTag(ctieu, "b1", errors, true)
      checkIntTag(ctieu, "b4", errors, false)
      checkIntTag(ctieu, "c1", errors, true)
      checkIntTag(ctieu, "c4", errors, true)
      checkIntTag(ctieu, "c10", errors, false)
      checkIntTag(ctieu, "g", errors, true)
      const rateRaw = getStr(ctieu, "thueSuat")
      const rate = rateRaw ? Number(rateRaw) : NaN
      if (!Number.isFinite(rate) || rate < 0 || rate > 50) {
        errors.push({
          code: "INVALID_CIT_RATE",
          field: "thueSuat",
          message: `Thuế suất TNDN không hợp lệ ("${rateRaw ?? ""}").`
        })
      }
    } else if (detectedForm === "01/CNKD" || maTKhai === "473") {
      checkIntTag(ctieu, "ct32_TongDoanhThu", errors, false)
      checkIntTag(ctieu, "ct32_TongThueGTGT", errors, false)
      checkIntTag(ctieu, "ct32_TongThueTNCN", errors, false)
    }
  }

  return {
    valid: errors.length === 0,
    formCode: detectedForm,
    maTKhai,
    taxCode,
    period: kyKKhai,
    periodFromDmy,
    periodToDmy,
    errors,
    warnings
  }
}
