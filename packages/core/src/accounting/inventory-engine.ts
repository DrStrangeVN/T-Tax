import type { InventoryCostingMethod } from "../types.js"

export interface StockCostLayer {
  qty: number
  unitCostVnd: number
}

export interface StockMovementStepInput {
  movementType: "in" | "out" | "adjustment"
  quantity: number
  unitCostVnd?: number
}

export interface StockMovementStepResult {
  movementType: "in" | "out" | "adjustment"
  quantity: number
  unitCostVnd: number
  totalCostVnd: number
  remainingQtyAfter: number
  remainingValueAfter: number
  avgCostAfterVnd: number
}

function roundQty(q: number): number {
  return Math.round(q * 1_000_000) / 1_000_000
}

/**
 * Pure deterministic Vietnam inventory costing engine supporting:
 * - Weighted-Average ("weighted_average" — Bình quân gia quyền tức thời)
 * - FIFO ("fifo" — Nhập trước, xuất trước)
 * Computes exact COGS (TK 632) and remaining balance (TK 152/156) across a sequence of movements.
 */
export function replayInventoryMovements(
  method: InventoryCostingMethod,
  movements: StockMovementStepInput[]
): {
  steps: StockMovementStepResult[]
  quantityOnHand: number
  averageUnitCostVnd: number
  totalValueVnd: number
  layers: StockCostLayer[]
} {
  let qtyOnHand = 0
  let totalValueVnd = 0
  const layers: StockCostLayer[] = []
  const steps: StockMovementStepResult[] = []

  for (const mv of movements) {
    const qty = roundQty(Number(mv.quantity) || 0)
    if (qty === 0) {
      throw new Error("Số lượng nhập/xuất kho phải khác 0.")
    }

    if (mv.movementType === "in") {
      if (qty < 0) throw new Error("Số lượng nhập kho phải lớn hơn 0.")
      const unitCost = Math.max(0, Math.round(Number(mv.unitCostVnd) || 0))
      const totalCost = Math.round(qty * unitCost)
      qtyOnHand = roundQty(qtyOnHand + qty)
      totalValueVnd += totalCost
      layers.push({ qty, unitCostVnd: unitCost })
      const avg = qtyOnHand > 0 ? Math.round(totalValueVnd / qtyOnHand) : 0
      steps.push({
        movementType: "in",
        quantity: qty,
        unitCostVnd: unitCost,
        totalCostVnd: totalCost,
        remainingQtyAfter: qtyOnHand,
        remainingValueAfter: totalValueVnd,
        avgCostAfterVnd: avg
      })
    } else if (mv.movementType === "out") {
      if (qty < 0) throw new Error("Số lượng xuất kho phải lớn hơn 0.")
      if (qty > qtyOnHand + 1e-6) {
        throw new Error(`Không đủ tồn kho để xuất (cần ${qty}, hiện có ${qtyOnHand}).`)
      }

      let outTotalCost = 0
      let outUnitCost = 0

      if (method === "fifo") {
        let remainToConsume = qty
        while (remainToConsume > 1e-6 && layers.length > 0) {
          const head = layers[0]!
          const take = Math.min(head.qty, remainToConsume)
          outTotalCost += Math.round(take * head.unitCostVnd)
          head.qty = roundQty(head.qty - take)
          remainToConsume = roundQty(remainToConsume - take)
          if (head.qty <= 1e-6) layers.shift()
        }
        qtyOnHand = roundQty(Math.max(0, qtyOnHand - qty))
        totalValueVnd = Math.max(0, totalValueVnd - outTotalCost)
        if (qtyOnHand <= 1e-6) {
          // Avoid residual 1-VND rounding dust when stock reaches 0
          outTotalCost += totalValueVnd
          totalValueVnd = 0
          qtyOnHand = 0
        }
        outUnitCost = qty > 0 ? Math.round(outTotalCost / qty) : 0
      } else {
        // Weighted average (moving average)
        const currentAvg = qtyOnHand > 0 ? totalValueVnd / qtyOnHand : 0
        if (Math.abs(qtyOnHand - qty) <= 1e-6) {
          outTotalCost = totalValueVnd
          qtyOnHand = 0
          totalValueVnd = 0
        } else {
          outTotalCost = Math.round(qty * currentAvg)
          qtyOnHand = roundQty(qtyOnHand - qty)
          totalValueVnd = Math.max(0, totalValueVnd - outTotalCost)
        }
        outUnitCost = qty > 0 ? Math.round(outTotalCost / qty) : 0
        // Keep FIFO layers synchronized proportionally just in case method is inspected
        let remainToTrim = qty
        while (remainToTrim > 1e-6 && layers.length > 0) {
          const head = layers[0]!
          const take = Math.min(head.qty, remainToTrim)
          head.qty = roundQty(head.qty - take)
          remainToTrim = roundQty(remainToTrim - take)
          if (head.qty <= 1e-6) layers.shift()
        }
      }

      const avgAfter = qtyOnHand > 0 ? Math.round(totalValueVnd / qtyOnHand) : 0
      steps.push({
        movementType: "out",
        quantity: qty,
        unitCostVnd: outUnitCost,
        totalCostVnd: outTotalCost,
        remainingQtyAfter: qtyOnHand,
        remainingValueAfter: totalValueVnd,
        avgCostAfterVnd: avgAfter
      })
    } else {
      // Stock adjustment (+/- qty)
      if (qty > 0) {
        const fallbackUnit = qtyOnHand > 0 ? Math.round(totalValueVnd / qtyOnHand) : 0
        const unitCost = mv.unitCostVnd !== undefined ? Math.max(0, Math.round(mv.unitCostVnd)) : fallbackUnit
        const totalCost = Math.round(qty * unitCost)
        qtyOnHand = roundQty(qtyOnHand + qty)
        totalValueVnd += totalCost
        layers.push({ qty, unitCostVnd: unitCost })
        const avgAfter = qtyOnHand > 0 ? Math.round(totalValueVnd / qtyOnHand) : 0
        steps.push({
          movementType: "adjustment",
          quantity: qty,
          unitCostVnd: unitCost,
          totalCostVnd: totalCost,
          remainingQtyAfter: qtyOnHand,
          remainingValueAfter: totalValueVnd,
          avgCostAfterVnd: avgAfter
        })
      } else {
        const absQty = Math.abs(qty)
        if (absQty > qtyOnHand + 1e-6) {
          throw new Error(`Không thể điều chỉnh giảm vượt tồn kho (${absQty} > ${qtyOnHand}).`)
        }
        let adjCost = 0
        if (method === "fifo") {
          let remainToConsume = absQty
          while (remainToConsume > 1e-6 && layers.length > 0) {
            const head = layers[0]!
            const take = Math.min(head.qty, remainToConsume)
            adjCost += Math.round(take * head.unitCostVnd)
            head.qty = roundQty(head.qty - take)
            remainToConsume = roundQty(remainToConsume - take)
            if (head.qty <= 1e-6) layers.shift()
          }
          qtyOnHand = roundQty(Math.max(0, qtyOnHand - absQty))
          totalValueVnd = Math.max(0, totalValueVnd - adjCost)
          if (qtyOnHand <= 1e-6) {
            adjCost += totalValueVnd
            totalValueVnd = 0
            qtyOnHand = 0
          }
        } else {
          const currentAvg = qtyOnHand > 0 ? totalValueVnd / qtyOnHand : 0
          if (Math.abs(qtyOnHand - absQty) <= 1e-6) {
            adjCost = totalValueVnd
            qtyOnHand = 0
            totalValueVnd = 0
          } else {
            adjCost = Math.round(absQty * currentAvg)
            qtyOnHand = roundQty(Math.max(0, qtyOnHand - absQty))
            totalValueVnd = Math.max(0, totalValueVnd - adjCost)
          }
          let remainToTrim = absQty
          while (remainToTrim > 1e-6 && layers.length > 0) {
            const head = layers[0]!
            const take = Math.min(head.qty, remainToTrim)
            head.qty = roundQty(head.qty - take)
            remainToTrim = roundQty(remainToTrim - take)
            if (head.qty <= 1e-6) layers.shift()
          }
        }
        const avgAfter = qtyOnHand > 0 ? Math.round(totalValueVnd / qtyOnHand) : 0
        steps.push({
          movementType: "adjustment",
          quantity: qty,
          unitCostVnd: absQty > 0 ? Math.round(adjCost / absQty) : 0,
          totalCostVnd: adjCost,
          remainingQtyAfter: qtyOnHand,
          remainingValueAfter: totalValueVnd,
          avgCostAfterVnd: avgAfter
        })
      }
    }
  }

  return {
    steps,
    quantityOnHand: qtyOnHand,
    averageUnitCostVnd: qtyOnHand > 0 ? Math.round(totalValueVnd / qtyOnHand) : 0,
    totalValueVnd,
    layers
  }
}
