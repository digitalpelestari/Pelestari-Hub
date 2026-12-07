"use client"

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import type { StatusKomisi } from "@/lib/komisi"

type NotaKomisiDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  nomorNota: string
  nomorInvoice: string
  perusahaan: string
  tanggal: string
  nominalKomisi: number
  komisiDibayar?: number
  status: StatusKomisi
}

const formatIDR = (amount: number) =>
  new Intl.NumberFormat("id-ID", {
    style: "currency",
    currency: "IDR",
    minimumFractionDigits: 0,
  }).format(amount || 0)

const formatTanggal = (value: string) => {
  if (!value) return "-"
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleDateString("id-ID", {
    day: "numeric",
    month: "long",
    year: "numeric",
  })
}

export function NotaKomisiDialog({
  open,
  onOpenChange,
  nomorNota,
  nomorInvoice,
  perusahaan,
  tanggal,
  nominalKomisi,
  komisiDibayar = 0,
  status,
}: NotaKomisiDialogProps) {
  const lunas = status === "Lunas"
  const sisa = Math.max(0, nominalKomisi - komisiDibayar)

  const rows: { label: string; value: string }[] = [
    { label: "No. Nota", value: nomorNota || "-" },
    { label: "No. Invoice", value: nomorInvoice || "-" },
    { label: "Perusahaan", value: perusahaan || "-" },
    { label: "Tanggal", value: formatTanggal(tanggal) },
  ]

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Nota Komisi</DialogTitle>
          <DialogDescription>
            Dibuat otomatis dari invoice. Status hanya berubah lewat jurnal
            pembayaran.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <dl className="divide-y divide-zinc-100 rounded-lg border border-zinc-200 text-xs dark:divide-zinc-800 dark:border-zinc-800">
            {rows.map((row) => (
              <div
                key={row.label}
                className="flex justify-between gap-4 px-3 py-2"
              >
                <dt className="text-zinc-500">{row.label}</dt>
                <dd className="text-right font-medium text-zinc-900 dark:text-zinc-100">
                  {row.value}
                </dd>
              </div>
            ))}
          </dl>

          <div className="space-y-1.5 rounded-lg bg-zinc-50 p-3 text-xs dark:bg-zinc-900">
            <div className="flex justify-between">
              <span className="text-zinc-500">Nominal Komisi</span>
              <span className="font-mono font-semibold">
                {formatIDR(nominalKomisi)}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-zinc-500">Sudah Dibayar</span>
              <span className="font-mono">{formatIDR(komisiDibayar)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-zinc-500">Sisa</span>
              <span className="font-mono">{formatIDR(sisa)}</span>
            </div>
          </div>

          <div className="flex items-center justify-between">
            <span className="text-xs text-zinc-500">Status</span>
            <span
              className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                lunas
                  ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-400"
                  : "bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-400"
              }`}
            >
              {status}
            </span>
          </div>

          <p className="text-[11px] text-zinc-400">
            Pembayaran dicatat di jurnal: Debit 22100 Utang PPh 21 / Kredit
            Kas/Bank, dengan No. Referensi berisi nomor invoice atau nomor nota
            ini.
          </p>
        </div>
      </DialogContent>
    </Dialog>
  )
}
