// =========================================================================
// KOMISI INVOICE
// - Nomor nota mengikuti nomor invoice, "INV" diganti "NOTA".
//   Contoh: 001/INV/XII/2026/G -> 001/NOTA/XII/2026/G
// - Status komisi tidak bisa diubah manual. Komisi "Lunas" hanya jika
//   jurnal pembayaran (Debit 22100, no_referensi = nomor invoice atau
//   nomor nota) sudah menutup seluruh nominal komisi.
// =========================================================================

export type StatusKomisi = "Belum Lunas" | "Lunas"

export function nomorNotaDari(nomorInvoice: string | null | undefined) {
  const nomor = String(nomorInvoice || "").trim()
  if (!nomor) return ""
  return nomor.replace(/\bINV\b/, "NOTA")
}

export function statusKomisi(
  nominalKomisi: number,
  komisiDibayar: number
): StatusKomisi {
  const nominal = Math.round(Number(nominalKomisi) || 0)
  const dibayar = Math.round(Number(komisiDibayar) || 0)
  return nominal > 0 && dibayar >= nominal ? "Lunas" : "Belum Lunas"
}
