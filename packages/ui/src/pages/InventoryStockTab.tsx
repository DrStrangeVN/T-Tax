import React, { useCallback, useEffect, useMemo, useState } from "react"
import { ArrowDownLeft, ArrowUpRight, Boxes, Plus, Trash2 } from "lucide-react"
import type {
  InventoryCostingMethod,
  InventoryItemDTO,
  InventoryStockCardReport,
  WorkspaceDTO
} from "@t-tax/core/browser"
import { useTransport } from "../transport/client.js"
import { MoneyInput } from "../components/MoneyInput.js"
import { formatDateVi, formatMoney } from "../utils/format.js"

interface InventoryTabProps {
  workspace: WorkspaceDTO
  onChanged: () => void
  onToast: (msg: string, tone?: "ok" | "warn" | "err") => void
}

export function InventoryStockTab({ workspace, onChanged, onToast }: InventoryTabProps) {
  const transport = useTransport()
  const [items, setItems] = useState<InventoryItemDTO[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [stockCard, setStockCard] = useState<InventoryStockCardReport | null>(null)

  const [itemForm, setItemForm] = useState({
    sku: "",
    name: "",
    unit: "Cái",
    accountCode: "156",
    costingMethod: "weighted_average" as InventoryCostingMethod
  })

  const [mvForm, setMvForm] = useState({
    movementType: "in" as "in" | "out" | "adjustment",
    movementDate: new Date().toISOString().slice(0, 10),
    quantity: 1,
    unitCostVnd: 0,
    counterAccount: "331",
    postJournal: true,
    note: ""
  })

  const load = useCallback(async () => {
    if (!transport.listInventoryItems) return
    const list = await transport.listInventoryItems(workspace.id)
    setItems(list)
    const activeId = selectedId && list.some((i) => i.id === selectedId) ? selectedId : list[0]?.id ?? null
    setSelectedId(activeId)
    if (activeId && transport.getInventoryStockCard) {
      setStockCard(await transport.getInventoryStockCard(workspace.id, activeId))
    } else {
      setStockCard(null)
    }
  }, [workspace.id, transport, selectedId])

  useEffect(() => {
    load().catch(() => {})
  }, [load])

  const totalInventoryValue = useMemo(() => items.reduce((s, i) => s + i.totalValueVnd, 0), [items])

  const handleCreateItem = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!transport.upsertInventoryItem) return
    if (!itemForm.sku.trim() || !itemForm.name.trim()) {
      onToast("Nhập mã SKU và tên vật tư / hàng hóa.", "warn")
      return
    }
    try {
      const created = await transport.upsertInventoryItem(workspace.id, itemForm)
      setItemForm({ sku: "", name: "", unit: "Cái", accountCode: "156", costingMethod: "weighted_average" })
      setSelectedId(created.id)
      onToast(`Đã tạo mã hàng tồn kho ${created.sku}.`, "ok")
      await load()
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Lỗi tạo mã hàng", "err")
    }
  }

  const handleRecordMovement = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!transport.recordInventoryMovement || !selectedId) {
      onToast("Chọn mã hàng để ghi nhận nhập/xuất kho.", "warn")
      return
    }
    try {
      const res = await transport.recordInventoryMovement(workspace.id, {
        itemId: selectedId,
        ...mvForm
      })
      onToast(
        `Đã ghi nhận ${mvForm.movementType === "in" ? "Nhập kho" : mvForm.movementType === "out" ? "Xuất kho (COGS 632/156)" : "Điều chỉnh"} ${res.movement.quantity} ${res.item.unit} — ${formatMoney(res.movement.totalCostVnd)} (${res.movement.voucherNo}).`,
        "ok"
      )
      setMvForm({ ...mvForm, note: "" })
      await load()
      onChanged()
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Lỗi ghi nhận nhập/xuất kho", "err")
    }
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col p-4 gap-3.5 overflow-y-auto">
      {/* KPIs */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 shrink-0">
        <div className="rounded-[12px] border border-[var(--line)] bg-[var(--panel)] p-3">
          <div className="text-[11px] text-[var(--muted)]">Tổng Mã hàng (TK 152/156)</div>
          <div className="text-[18px] font-bold tnum mt-0.5">{items.length}</div>
          <div className="text-[10.5px] text-[var(--dim)]">Hỗ trợ FIFO & Bình quân gia quyền</div>
        </div>
        <div className="rounded-[12px] border border-[var(--line)] bg-[var(--panel)] p-3">
          <div className="text-[11px] text-[var(--muted)]">Tổng Giá trị Tồn kho</div>
          <div className="text-[18px] font-bold tnum text-[var(--cyan)] mt-0.5">{formatMoney(totalInventoryValue)}</div>
        </div>
        <div className="rounded-[12px] border border-[var(--line)] bg-[var(--panel)] p-3">
          <div className="text-[11px] text-[var(--muted)]">Nhập kho (thẻ đang chọn)</div>
          <div className="text-[18px] font-bold tnum text-[var(--green)] mt-0.5">{formatMoney(stockCard?.totalInValueVnd ?? 0)}</div>
          <div className="text-[10.5px] text-[var(--dim)] tnum">SL nhập: {stockCard?.totalInQty ?? 0}</div>
        </div>
        <div className="rounded-[12px] border border-[var(--line)] bg-[var(--panel)] p-3">
          <div className="text-[11px] text-[var(--muted)]">Giá vốn Xuất kho (TK 632)</div>
          <div className="text-[18px] font-bold tnum text-[var(--amber)] mt-0.5">{formatMoney(stockCard?.totalOutValueVnd ?? 0)}</div>
          <div className="text-[10.5px] text-[var(--dim)] tnum">SL xuất: {stockCard?.totalOutQty ?? 0}</div>
        </div>
      </div>

      {/* Create SKU Form */}
      <form
        onSubmit={handleCreateItem}
        className="rounded-[13px] border border-[var(--line)] bg-[var(--panel)] p-3.5 grid grid-cols-1 md:grid-cols-12 gap-2 items-end shrink-0"
      >
        <div className="md:col-span-2">
          <label className="block text-[10.5px] text-[var(--muted)] mb-1">Mã SKU</label>
          <input
            value={itemForm.sku}
            onChange={(e) => setItemForm({ ...itemForm, sku: e.target.value })}
            placeholder="SP-001"
            className="w-full h-8 px-2.5 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] font-mono text-[12px]"
          />
        </div>
        <div className="md:col-span-3">
          <label className="block text-[10.5px] text-[var(--muted)] mb-1">Tên Vật tư / Hàng hóa</label>
          <input
            value={itemForm.name}
            onChange={(e) => setItemForm({ ...itemForm, name: e.target.value })}
            placeholder="Laptop / Nguyên liệu..."
            className="w-full h-8 px-2.5 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px]"
          />
        </div>
        <div className="md:col-span-1">
          <label className="block text-[10.5px] text-[var(--muted)] mb-1">ĐVT</label>
          <input
            value={itemForm.unit}
            onChange={(e) => setItemForm({ ...itemForm, unit: e.target.value })}
            className="w-full h-8 px-2 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px]"
          />
        </div>
        <div className="md:col-span-2">
          <label className="block text-[10.5px] text-[var(--muted)] mb-1">TK Kho</label>
          <select
            value={itemForm.accountCode}
            onChange={(e) => setItemForm({ ...itemForm, accountCode: e.target.value })}
            className="w-full h-8 px-2 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px]"
          >
            <option value="156" className="bg-[var(--panel-solid)]">156 — Hàng hóa</option>
            <option value="152" className="bg-[var(--panel-solid)]">152 — Nguyên vật liệu</option>
            <option value="153" className="bg-[var(--panel-solid)]">153 — Công cụ dụng cụ</option>
          </select>
        </div>
        <div className="md:col-span-2">
          <label className="block text-[10.5px] text-[var(--muted)] mb-1">PP Tính giá xuất</label>
          <select
            value={itemForm.costingMethod}
            onChange={(e) => setItemForm({ ...itemForm, costingMethod: e.target.value as InventoryCostingMethod })}
            className="w-full h-8 px-2 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px]"
          >
            <option value="weighted_average" className="bg-[var(--panel-solid)]">Bình quân gia quyền</option>
            <option value="fifo" className="bg-[var(--panel-solid)]">FIFO (Nhập trước xuất trước)</option>
          </select>
        </div>
        <div className="md:col-span-2">
          <button type="submit" className="pb w-full justify-center h-8">
            <Plus size={13} />
            <span>Thêm mã kho</span>
          </button>
        </div>
      </form>

      {/* Master-Detail: SKU List + Stock Card & Movement Posting */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3.5 min-h-0">
        <div className="lg:col-span-5 rounded-[14px] border border-[var(--line)] bg-[var(--panel)] overflow-hidden">
          <div className="px-3.5 py-2.5 border-b border-[var(--line)] bg-[var(--raised)] text-[12px] font-semibold flex items-center gap-1.5">
            <Boxes size={14} className="text-[var(--cyan)]" />
            <span>Danh mục Hàng tồn kho ({items.length})</span>
          </div>
          <div className="divide-y divide-[var(--line)] max-h-[380px] overflow-y-auto">
            {items.length === 0 ? (
              <div className="p-6 text-center text-[12px] text-[var(--dim)]">Chưa có mã hàng tồn kho nào.</div>
            ) : (
              items.map((it) => (
                <div
                  key={it.id}
                  onClick={() => setSelectedId(it.id)}
                  className={`px-3.5 py-2.5 cursor-pointer flex items-center justify-between gap-2 transition-colors ${
                    selectedId === it.id ? "bg-[var(--cyan-s)]" : "hover:bg-[var(--hover)]"
                  }`}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="font-mono font-semibold text-[11.5px]">{it.sku}</span>
                      <span className="tag">{it.accountCode}</span>
                      <span className="tag">{it.costingMethod === "fifo" ? "FIFO" : "BQGQ"}</span>
                    </div>
                    <div className="text-[12px] font-medium truncate">{it.name}</div>
                    <div className="text-[10.5px] text-[var(--dim)] tnum">
                      Tồn: <strong>{it.quantityOnHand} {it.unit}</strong> · ĐG BQ: {formatMoney(it.averageUnitCostVnd)}
                    </div>
                  </div>
                  <div className="text-right shrink-0 flex items-center gap-2">
                    <div className="text-[12px] font-bold tnum text-[var(--cyan)]">{formatMoney(it.totalValueVnd)}</div>
                    <button
                      type="button"
                      onClick={async (ev) => {
                        ev.stopPropagation()
                        try {
                          await transport.deleteInventoryItem?.(workspace.id, it.id)
                          onToast(`Đã xóa mã hàng ${it.sku}.`, "ok")
                          await load()
                        } catch (err) {
                          onToast(err instanceof Error ? err.message : "Không thể xóa mã hàng", "err")
                        }
                      }}
                      className="text-[var(--rose)] hover:opacity-80"
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="lg:col-span-7 space-y-3">
          {selectedId && (
            <form
              onSubmit={handleRecordMovement}
              className="rounded-[13px] border border-[var(--line)] bg-[var(--panel)] p-3.5 grid grid-cols-2 sm:grid-cols-6 gap-2 items-end"
            >
              <div>
                <label className="block text-[10.5px] text-[var(--muted)] mb-1">Loại phiếu</label>
                <select
                  value={mvForm.movementType}
                  onChange={(e) => setMvForm({ ...mvForm, movementType: e.target.value as "in" | "out" | "adjustment" })}
                  className="w-full h-8 px-2 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px]"
                >
                  <option value="in" className="bg-[var(--panel-solid)]">Nhập kho</option>
                  <option value="out" className="bg-[var(--panel-solid)]">Xuất kho (COGS)</option>
                  <option value="adjustment" className="bg-[var(--panel-solid)]">Điều chỉnh</option>
                </select>
              </div>
              <div>
                <label className="block text-[10.5px] text-[var(--muted)] mb-1">Ngày chứng từ</label>
                <input
                  type="date"
                  value={mvForm.movementDate}
                  onChange={(e) => setMvForm({ ...mvForm, movementDate: e.target.value })}
                  className="w-full h-8 px-2 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px] tnum"
                />
              </div>
              <div>
                <label className="block text-[10.5px] text-[var(--muted)] mb-1">Số lượng</label>
                <input
                  type="number"
                  step="any"
                  value={mvForm.quantity}
                  onChange={(e) => setMvForm({ ...mvForm, quantity: Number(e.target.value) })}
                  className="w-full h-8 px-2 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px] tnum"
                />
              </div>
              <div>
                <label className="block text-[10.5px] text-[var(--muted)] mb-1">
                  {mvForm.movementType === "out" ? "ĐG xuất (tự động)" : "Đơn giá nhập"}
                </label>
                <MoneyInput
                  value={mvForm.unitCostVnd}
                  onChange={(v) => setMvForm({ ...mvForm, unitCostVnd: v })}
                  className="w-full h-8 px-2 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px] tnum"
                />
              </div>
              <div>
                <label className="block text-[10.5px] text-[var(--muted)] mb-1">TK đối ứng</label>
                <input
                  value={mvForm.movementType === "out" ? "632" : mvForm.counterAccount}
                  disabled={mvForm.movementType === "out"}
                  onChange={(e) => setMvForm({ ...mvForm, counterAccount: e.target.value })}
                  className="w-full h-8 px-2 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] font-mono text-[12px]"
                />
              </div>
              <div>
                <button type="submit" className="pb w-full justify-center h-8">
                  {mvForm.movementType === "out" ? <ArrowUpRight size={13} /> : <ArrowDownLeft size={13} />}
                  <span>Ghi sổ</span>
                </button>
              </div>
              <div className="col-span-2 sm:col-span-4">
                <input
                  placeholder="Diễn giải phiếu nhập / xuất..."
                  value={mvForm.note}
                  onChange={(e) => setMvForm({ ...mvForm, note: e.target.value })}
                  className="w-full h-8 px-2.5 rounded-[8px] bg-[var(--raised)] border border-[var(--line)] text-[12px]"
                />
              </div>
              <label className="col-span-2 flex items-center gap-1.5 text-[11px] text-[var(--muted)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={mvForm.postJournal}
                  onChange={(e) => setMvForm({ ...mvForm, postJournal: e.target.checked })}
                />
                <span>Hạch toán Nợ 632 / Có {stockCard?.item.accountCode ?? "156"}</span>
              </label>
            </form>
          )}

          {/* Stock Card Table */}
          <div className="rounded-[14px] border border-[var(--line)] bg-[var(--panel)] overflow-x-auto">
            <div className="px-3.5 py-2 border-b border-[var(--line)] bg-[var(--raised)] text-[12px] font-semibold flex items-center justify-between">
              <span>
                Thẻ kho {stockCard ? `${stockCard.item.sku} — ${stockCard.item.name}` : ""}
              </span>
              {stockCard && (
                <span className="text-[11px] text-[var(--muted)] tnum">
                  Tồn cuối: {stockCard.closingQty} {stockCard.item.unit} · {formatMoney(stockCard.closingValueVnd)}
                </span>
              )}
            </div>
            <table className="w-full text-left border-collapse text-[11.5px]">
              <thead>
                <tr className="bg-[var(--sheet-bg)] border-b border-[var(--line)] text-[10px] uppercase text-[var(--muted)]">
                  <th className="py-2 px-3">Ngày / Số phiếu</th>
                  <th className="py-2 px-3">Loại</th>
                  <th className="py-2 px-3 text-right">SL</th>
                  <th className="py-2 px-3 text-right">Đơn giá</th>
                  <th className="py-2 px-3 text-right">Thành tiền</th>
                  <th className="py-2 px-3 text-right">Tồn sau</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--line)]">
                {!stockCard || stockCard.movements.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-7 text-center text-[var(--dim)]">
                      Chưa có phiếu nhập / xuất kho nào cho mã hàng này.
                    </td>
                  </tr>
                ) : (
                  stockCard.movements.map((mv) => (
                    <tr key={mv.id} className="hover:bg-[var(--hover)]">
                      <td className="py-2 px-3">
                        <div className="font-mono font-semibold">{mv.voucherNo}</div>
                        <div className="text-[10px] text-[var(--dim)] tnum">{formatDateVi(mv.movementDate)}</div>
                      </td>
                      <td className="py-2 px-3">
                        <span className={`tag ${mv.movementType === "in" ? "tag-ok" : mv.movementType === "out" ? "tag-warn" : ""}`}>
                          {mv.movementType === "in" ? "Nhập" : mv.movementType === "out" ? "Xuất COGS" : "ĐC"}
                        </span>
                      </td>
                      <td className="py-2 px-3 text-right tnum">{mv.quantity}</td>
                      <td className="py-2 px-3 text-right tnum">{formatMoney(mv.unitCostVnd)}</td>
                      <td className="py-2 px-3 text-right tnum font-semibold">{formatMoney(mv.totalCostVnd)}</td>
                      <td className="py-2 px-3 text-right tnum text-[var(--cyan)]">{mv.remainingQtyAfter}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  )
}
