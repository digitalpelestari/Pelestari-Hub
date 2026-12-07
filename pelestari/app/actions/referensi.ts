"use server";

import { db } from "@/lib/db";
import { nomorNotaDari } from "@/lib/komisi";

export type ReferensiTipe = "invoice" | "po";

export interface ReferensiInvoiceData {
  tipe: "invoice";
  nomor: string;
  perusahaan_tujuan: string;
  npwp: string | null;
  alamat_perusahaan: string | null;
  tanggal: string;
  tanggal_jatuhtempo: string | null;
  total: number;
  bayar_1: number;
  bayar_2: number;
  sisa_tagihan: number;
  status: string;
  // Komisi invoice ini (null jika tidak ada komisi)
  komisi: ReferensiNotaData | null;
}

export interface ReferensiPoData {
  tipe: "po";
  nomor: string;
  vendor_nama: string;
  vendor_pic: string | null;
  vendor_email: string | null;
  tanggal_po: string;
  jatuh_tempo: string | null;
  tempo_hari: number | null;
  total_harga: number;
  bayar_1: number;
  bayar_2: number;
  tanggal_bayar_1: string | null;
  tanggal_bayar_2: string | null;
  sisa_tagihan: number;
  status_pembayaran: string;
}

export interface ReferensiNotaData {
  tipe: "nota";
  nomor: string; // nomor nota komisi
  nomor_invoice: string;
  perusahaan_tujuan: string;
  nominal_komisi: number;
  komisi_dibayar: number;
  sisa_tagihan: number; // sisa komisi yang belum dibayar
  status: string;
}

export type ReferensiMatch =
  | { found: "invoice"; data: ReferensiInvoiceData }
  | { found: "po"; data: ReferensiPoData }
  | { found: "nota"; data: ReferensiNotaData }
  | { found: null };

/**
 * Data komisi sebuah invoice (dicocokkan persis ke nomor invoice).
 * Null jika invoice tidak ada atau tidak punya komisi.
 */
async function komisiDariInvoice(
  conn: any,
  nomorInvoice: string
): Promise<ReferensiNotaData | null> {
  const nomorNota = nomorNotaDari(nomorInvoice);

  const [rows]: any = await conn.query(
    `SELECT nomor_invoice, perusahaan_tujuan, nominal_komisi
     FROM tb_invoice
     WHERE BINARY TRIM(nomor_invoice) = BINARY ?
       AND COALESCE(nominal_komisi, 0) > 0
     LIMIT 1`,
    [nomorInvoice]
  );
  if (!Array.isArray(rows) || rows.length === 0) return null;

  const inv = rows[0];
  const nominal = Math.round(Number(inv.nominal_komisi) || 0);

  // Pembayaran komisi = Debit 22100 dengan referensi nomor invoice / nota.
  const [bayarRows]: any = await conn.query(
    `SELECT COALESCE(SUM(ji.debit), 0) AS dibayar
     FROM tb_jurnal j
     JOIN tb_jurnal_item ji ON ji.jurnal_id = j.id
     WHERE ji.no_akun = '22100'
       AND COALESCE(ji.debit, 0) > 0
       AND BINARY TRIM(j.no_referensi) IN (BINARY ?, BINARY ?)`,
    [nomorInvoice, nomorNota]
  );
  const dibayar = Math.round(Number(bayarRows?.[0]?.dibayar) || 0);

  return {
    tipe: "nota",
    nomor: nomorNota,
    nomor_invoice: inv.nomor_invoice,
    perusahaan_tujuan: inv.perusahaan_tujuan || "",
    nominal_komisi: nominal,
    komisi_dibayar: dibayar,
    sisa_tagihan: Math.max(0, nominal - dibayar),
    status: dibayar >= nominal ? "Lunas" : "Belum Lunas",
  };
}

/**
 * Lookup nota komisi. Nomor nota = nomor invoice dengan "INV" diganti "NOTA".
 */
async function lookupNotaKomisi(
  conn: any,
  nomorNota: string
): Promise<ReferensiNotaData | null> {
  if (!/\bNOTA\b/.test(nomorNota)) return null;
  return komisiDariInvoice(conn, nomorNota.replace(/\bNOTA\b/, "INV"));
}

/**
 * Dipakai server action jurnal di dalam transaksi (koneksi yang sama).
 * Menerima nomor nota atau nomor invoice.
 */
export async function lookupKomisiTx(
  conn: any,
  nomorNotaAtauInvoice: string
): Promise<ReferensiNotaData | null> {
  const nomor = (nomorNotaAtauInvoice || "").trim();
  return (
    (await lookupNotaKomisi(conn, nomor)) ??
    (await komisiDariInvoice(conn, nomor))
  );
}

/**
 * Lookup No. Referensi ke tabel tb_invoice lalu tb_po.
 * Dipakai oleh halaman Kasir untuk auto-detect invoice/PO dan mengisi otomatis baris jurnal.
 */
export async function lookupReferensi(noRef: string): Promise<ReferensiMatch> {
  const trimmed = (noRef || "").trim();
  if (trimmed.length < 3) return { found: null };

  const like = `%${trimmed}%`;

  try {
    // Nota komisi dicek lebih dulu (nomor nota berisi "NOTA").
    const nota = await lookupNotaKomisi(db, trimmed);
    if (nota) return { found: "nota", data: nota };

    const [invoices]: any = await db.query(
      `SELECT nomor_invoice, perusahaan_tujuan, npwp, alamat_perusahaan,
              tanggal, tanggal_jatuhtempo, total, bayar_1, bayar_2, status
       FROM tb_invoice
       WHERE nomor_invoice LIKE ?
       ORDER BY id DESC
       LIMIT 1`,
      [like]
    );

    if (Array.isArray(invoices) && invoices.length > 0) {
      const inv = invoices[0];
      const total = Number(inv.total) || 0;
      const b1 = Number(inv.bayar_1) || 0;
      const b2 = Number(inv.bayar_2) || 0;
      const sisa = total - b1 - b2;
      return {
        found: "invoice",
        data: {
          tipe: "invoice",
          nomor: inv.nomor_invoice,
          perusahaan_tujuan: inv.perusahaan_tujuan || "",
          npwp: inv.npwp || null,
          alamat_perusahaan: inv.alamat_perusahaan || null,
          tanggal: inv.tanggal,
          tanggal_jatuhtempo: inv.tanggal_jatuhtempo || null,
          total,
          bayar_1: b1,
          bayar_2: b2,
          sisa_tagihan: sisa,
          status: inv.status || "",
          komisi: await komisiDariInvoice(db, String(inv.nomor_invoice).trim()),
        },
      };
    }

    const [pos]: any = await db.query(
      `SELECT nomor_po, vendor_nama, vendor_pic, vendor_email,
              tanggal_po, jatuh_tempo, tempo_hari, total_harga, status_pembayaran,
              bayar_1, bayar_2, tanggal_bayar_1, tanggal_bayar_2
       FROM tb_po
       WHERE nomor_po LIKE ?
       ORDER BY id_po DESC
       LIMIT 1`,
      [like]
    );

    if (Array.isArray(pos) && pos.length > 0) {
      const po = pos[0];
      const totalHarga = Number(po.total_harga) || 0;
      const bayar1 = Number(po.bayar_1) || 0;
      const bayar2 = Number(po.bayar_2) || 0;
      const sisa = totalHarga - bayar1 - bayar2;
      return {
        found: "po",
        data: {
          tipe: "po",
          nomor: po.nomor_po,
          vendor_nama: po.vendor_nama || "",
          vendor_pic: po.vendor_pic || null,
          vendor_email: po.vendor_email || null,
          tanggal_po: po.tanggal_po,
          jatuh_tempo: po.jatuh_tempo || null,
          tempo_hari: po.tempo_hari != null ? Number(po.tempo_hari) : null,
          total_harga: totalHarga,
          bayar_1: bayar1,
          bayar_2: bayar2,
          tanggal_bayar_1: po.tanggal_bayar_1 || null,
          tanggal_bayar_2: po.tanggal_bayar_2 || null,
          sisa_tagihan: sisa,
          status_pembayaran: po.status_pembayaran || "",
        },
      };
    }

    return { found: null };
  } catch (error: any) {
    console.error("LOOKUP_REFERENSI_ERROR:", error.message);
    return { found: null };
  }
}