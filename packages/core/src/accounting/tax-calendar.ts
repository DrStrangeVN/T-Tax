import type { AccountingRegime, VietnamTaxDeadlineItem } from "../types.js"

function pad2(n: number): string {
  return String(n).padStart(2, "0")
}

function toIso(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

function toVi(d: Date): string {
  return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()}`
}

function diffDays(target: Date, today: Date): number {
  const utcTarget = Date.UTC(target.getFullYear(), target.getMonth(), target.getDate())
  const utcToday = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate())
  return Math.round((utcTarget - utcToday) / 86_400_000)
}

function classifyStatus(daysLeft: number, urgentThreshold = 10): VietnamTaxDeadlineItem["status"] {
  if (daysLeft < 0) return "overdue"
  if (daysLeft <= urgentThreshold) return "urgent"
  if (daysLeft <= 30) return "upcoming"
  return "ok"
}

/**
 * Computes official Vietnam statutory tax filing & payment deadlines locally
 * (Luật Quản lý thuế 38/2019/QH14, NĐ 126/2020/NĐ-CP, NĐ 91/2022/NĐ-CP).
 */
export function computeVietnamTaxDeadlines(
  now: Date = new Date(),
  taxPeriod: "monthly" | "quarterly" = "quarterly",
  regime: AccountingRegime = "TT99_2025"
): VietnamTaxDeadlineItem[] {
  const y = now.getFullYear()
  const m = now.getMonth() // 0-based
  const day = now.getDate()
  const today = new Date(y, m, day)
  const items: VietnamTaxDeadlineItem[] = []

  // 1. VAT 01/GTGT (or 01/CNKD for HKD)
  if (regime === "HKD_2026") {
    const currentQ = Math.floor(m / 3) + 1
    const qStartMonth = (currentQ - 1) * 3
    const inGrace = m === qStartMonth
    const targetQ = inGrace ? (currentQ === 1 ? 4 : currentQ - 1) : currentQ
    const targetYear = inGrace && currentQ === 1 ? y - 1 : y
    const due = inGrace ? new Date(y, qStartMonth + 1, 0) : new Date(y, qStartMonth + 4, 0)
    const daysLeft = diffDays(due, today)
    items.push({
      id: "hkd-01-cnkd",
      title: `Tờ khai thuế HKD Quý ${targetQ}/${targetYear}`,
      formCode: "01/CNKD",
      periodLabel: `Q${targetQ}/${targetYear}`,
      dueDateIso: toIso(due),
      dueDateVi: toVi(due),
      daysLeft,
      status: classifyStatus(daysLeft, 10),
      targetTab: "hkd",
      note: "Chậm nhất ngày cuối cùng của tháng đầu quý tiếp theo (NĐ 126/2020)."
    })
  } else if (taxPeriod === "monthly") {
    const targetMonth = day <= 20 ? (m === 0 ? 12 : m) : m + 1
    const targetYear = day <= 20 && m === 0 ? y - 1 : y
    const due = day <= 20 ? new Date(y, m, 20) : new Date(y, m + 1, 20)
    const daysLeft = diffDays(due, today)
    items.push({
      id: "vat-01-gtgt",
      title: `Tờ khai GTGT Tháng ${pad2(targetMonth)}/${targetYear}`,
      formCode: "01/GTGT",
      periodLabel: `T${pad2(targetMonth)}/${targetYear}`,
      dueDateIso: toIso(due),
      dueDateVi: toVi(due),
      daysLeft,
      status: classifyStatus(daysLeft, 7),
      targetTab: "vat",
      note: "Chậm nhất ngày 20 của tháng tiếp theo tháng phát sinh nghĩa vụ thuế."
    })
  } else {
    const currentQ = Math.floor(m / 3) + 1
    const qStartMonth = (currentQ - 1) * 3
    const inGrace = m === qStartMonth
    const targetQ = inGrace ? (currentQ === 1 ? 4 : currentQ - 1) : currentQ
    const targetYear = inGrace && currentQ === 1 ? y - 1 : y
    const due = inGrace ? new Date(y, qStartMonth + 1, 0) : new Date(y, qStartMonth + 4, 0)
    const daysLeft = diffDays(due, today)
    items.push({
      id: "vat-01-gtgt",
      title: `Tờ khai GTGT Quý ${targetQ}/${targetYear}`,
      formCode: "01/GTGT",
      periodLabel: `Q${targetQ}/${targetYear}`,
      dueDateIso: toIso(due),
      dueDateVi: toVi(due),
      daysLeft,
      status: classifyStatus(daysLeft, 10),
      targetTab: "vat",
      note: "Chậm nhất ngày cuối cùng của tháng đầu quý tiếp theo (Luật QLT 38)."
    })
  }

  // 2. Quarterly provisional CIT payment (Tạm nộp TNDN quý — ngày 30 tháng đầu quý sau, NĐ 91/2022)
  if (regime !== "HKD_2026") {
    const currentQ = Math.floor(m / 3) + 1
    const qStartMonth = (currentQ - 1) * 3
    const inCitWindow = m === qStartMonth && day <= 30
    const citQ = inCitWindow ? (currentQ === 1 ? 4 : currentQ - 1) : currentQ
    const citYear = inCitWindow && currentQ === 1 ? y - 1 : y
    const citDue = inCitWindow ? new Date(y, qStartMonth, 30) : new Date(y, qStartMonth + 3, 30)
    const citDaysLeft = diffDays(citDue, today)
    items.push({
      id: "cit-quarterly",
      title: `Tạm nộp Thuế TNDN Quý ${citQ}/${citYear}`,
      formCode: "TNDN Quý",
      periodLabel: `Q${citQ}/${citYear}`,
      dueDateIso: toIso(citDue),
      dueDateVi: toVi(citDue),
      daysLeft: citDaysLeft,
      status: classifyStatus(citDaysLeft, 10),
      targetTab: "statements",
      note: "Tổng tạm nộp 4 quý tối thiểu 80% số thuế TNDN phải nộp cả năm (NĐ 91/2022)."
    })

    // 3. Annual CIT/PIT finalization & Financial Statements (31/03)
    const march31ThisYear = new Date(y, 2, 31)
    const annualDue = today <= march31ThisYear ? march31ThisYear : new Date(y + 1, 2, 31)
    const fiscalYear = annualDue.getFullYear() - 1
    const annualDaysLeft = diffDays(annualDue, today)
    items.push({
      id: "annual-cit-bctc",
      title: `Quyết toán TNDN & Bộ BCTC năm ${fiscalYear}`,
      formCode: "03/TNDN + BCTC",
      periodLabel: `Năm ${fiscalYear}`,
      dueDateIso: toIso(annualDue),
      dueDateVi: toVi(annualDue),
      daysLeft: annualDaysLeft,
      status: classifyStatus(annualDaysLeft, 15),
      targetTab: "statements",
      note: "Chậm nhất ngày cuối cùng của tháng thứ 3 kể từ ngày kết thúc năm tài chính (31/03)."
    })
  } else {
    // HKD annual license fee / tax declaration reminder (30/01)
    const jan30ThisYear = new Date(y, 0, 30)
    const feeDue = today <= jan30ThisYear ? jan30ThisYear : new Date(y + 1, 0, 30)
    const feeDaysLeft = diffDays(feeDue, today)
    items.push({
      id: "hkd-license-fee",
      title: `Lệ phí Môn bài năm ${feeDue.getFullYear()}`,
      formCode: "01/LPMB",
      periodLabel: `Năm ${feeDue.getFullYear()}`,
      dueDateIso: toIso(feeDue),
      dueDateVi: toVi(feeDue),
      daysLeft: feeDaysLeft,
      status: classifyStatus(feeDaysLeft, 10),
      targetTab: "hkd",
      note: "Hạn nộp lệ phí môn bài hằng năm là 30/01."
    })
  }

  return items.sort((a, b) => a.daysLeft - b.daysLeft)
}
