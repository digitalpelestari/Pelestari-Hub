"use server";

import { db } from "@/lib/db";
import { revalidatePath } from "next/cache";
import ExcelJS from "exceljs";
import { lookupReferensi, lookupKomisiTx } from "@/app/actions/referensi";
import { catatActivityLog, getLogUser } from "@/lib/activityLog";

interface JurnalItemPayload {
  accountCode: string;
  debit: number;
  kredit: number;
  keterangan?: string;
}

interface JurnalPayload {
  tanggal: string;
  noRegistrasi: string;
  noReferensi: string;
  invoiceId?: number | null;
  poId?: number | null;
  penerimaId?: number | null;
  pemohonId?: number | null;
  keterangan: string;
  items: JurnalItemPayload[];
  /** Penanda untuk activity log. Import Excel mengirim "IMPORT". */
  logAksi?: "CREATE" | "IMPORT";
}

/**
 * Helper: Normalisasi nomor akun
 * Contoh: "3-9000" -> "39000"
 */
function normalisasiAkun(noAkun: string): string {
  return String(noAkun).trim().replace(/[^0-9A-Za-z]/g, "");
}

/**
 * Akun yang saldonya SELALU bertambah,
 * baik dicatat di Debit maupun di Kredit.
 * 81200 = POS PDP
 */
const SELALU_TAMBAH = new Set<string>(["81200"]);

/**
 * Helper: Cek apakah akun bersaldo normal Debit atau Kredit
 */
function isNormalDebit(noAkun: string): boolean {
  const akun = normalisasiAkun(noAkun);

  // Akun yang diperlakukan kredit-normal (Kredit = bertambah, Debit = berkurang)
  const KREDIT_NORMAL_OVERRIDE = new Set<string>([
    "13002",
    "13003",
    "13004",
    "41001",
    "41002",
    "81100",
    // 81200 (POS PDP) tidak di sini: ditangani oleh SELALU_TAMBAH

    // Utang Pajak (kredit-normal: Kredit = bertambah, Debit = berkurang)
    "22100", // Utang PPh 21
    "22101", // Utang PPh 23
    "22102", // Utang PPN
    "22103", // Utang PPh Badan
    "22104", // Utang Pasal 4 (2) Sewa Bangunan

    // Akun 98-001 & 98-002 (ditulis tanpa "-" karena sudah lewat normalisasiAkun)
    "98001",
    "98002", // Denda Pegawai
  ]);

  if (KREDIT_NORMAL_OVERRIDE.has(akun)) {
    return false;
  }

  // Dividen adalah akun debit-normal
  if (akun === "31101") {
    return true;
  }

  const prefix = akun.charAt(0);

  return (
    prefix === "1" ||
    prefix === "5" ||
    prefix === "6" ||
    prefix === "7" ||
    prefix === "8" ||
    prefix === "9"
  );
}

/**
 * Helper: Update saldo akun berdasarkan posisi normal
 */
async function applySaldoAkun(
  connection: any,
  noAkun: string,
  debit: number,
  kredit: number,
  isRevert: boolean = false
) {
  let netDelta: number;

  if (SELALU_TAMBAH.has(normalisasiAkun(noAkun))) {
    // Debit maupun Kredit sama-sama menambah saldo
    netDelta = debit + kredit;
  } else {
    const normalDebit = isNormalDebit(noAkun);
    netDelta = normalDebit ? debit - kredit : kredit - debit;
  }

  if (isRevert) {
    netDelta = -netDelta;
  }

  if (netDelta !== 0) {
    await connection.query(
      "UPDATE tb_akun SET saldo = saldo + ? WHERE no_akun = ?",
      [netDelta, noAkun]
    );
  }
}

/**
 * ============================================================
 * HELPER: SINKRONISASI PEMBAYARAN PURCHASE ORDER
 * ============================================================
 *
 * Sumber kebenaran pembayaran PO:
 * tb_jurnal + tb_jurnal_item
 *
 * Akun pembayaran PO:
 * 21100 = Utang Vendor
 *
 * Debit 21100 = pembayaran / mengurangi utang
 * Kredit 21100 = menambah utang
 *
 * Maksimal 2 slot pembayaran disimpan di tb_po:
 * bayar_1
 * tanggal_bayar_1
 * bayar_2
 * tanggal_bayar_2
 */
async function syncPembayaranPO(connection: any, poId: number) {
  const [poRows]: any = await connection.query(
    `SELECT
       id_po,
       total_harga
     FROM tb_po
     WHERE id_po = ?
     LIMIT 1`,
    [poId]
  );

  if (!poRows || poRows.length === 0) {
    throw new Error("Purchase Order tidak ditemukan");
  }

  const po = poRows[0];
  const totalPO = Number(po.total_harga) || 0;

  /**
   * Ambil seluruh jurnal yang terhubung ke PO
   */
  const [jurnalRows]: any = await connection.query(
    `SELECT
       j.id,
       j.tanggal,
       i.id AS item_id,
       i.no_akun,
       i.debit,
       i.kredit
     FROM tb_jurnal j
     INNER JOIN tb_jurnal_item i
       ON i.jurnal_id = j.id
     WHERE j.po_id = ?
     ORDER BY
       j.tanggal ASC,
       j.id ASC,
       i.id ASC`,
    [poId]
  );

  /**
   * Kelompokkan item berdasarkan jurnal.
   * Satu jurnal bisa memiliki banyak item.
   */
  const jurnalMap = new Map<number, any[]>();

  for (const row of jurnalRows) {
    const jurnalId = Number(row.id);

    if (!jurnalMap.has(jurnalId)) {
      jurnalMap.set(jurnalId, []);
    }

    jurnalMap.get(jurnalId)!.push(row);
  }

  const pembayaran: {
    tanggal: string;
    nominal: number;
  }[] = [];

  /**
   * Cari jurnal yang benar-benar merupakan pembayaran.
   * HANYA akun 21100 yang digunakan.
   */
  for (const [, jurnalItems] of jurnalMap) {
    let utangDebit = 0;
    let utangKredit = 0;

    for (const item of jurnalItems) {
      if (String(item.no_akun) === "21100") {
        utangDebit += Number(item.debit) || 0;
        utangKredit += Number(item.kredit) || 0;
      }
    }

    /**
     * Utang:
     * Debit  = mengurangi utang = pembayaran
     * Kredit = menambah utang  = bukan pembayaran
     */
    const netBayar = utangDebit - utangKredit;

    if (netBayar > 0) {
      pembayaran.push({
        tanggal: jurnalItems[0].tanggal,
        nominal: netBayar,
      });
    }
  }

  /**
   * MAPPING KE 2 SLOT PEMBAYARAN
   */
  let bayar1 = 0;
  let tanggalBayar1: string | null = null;

  let bayar2 = 0;
  let tanggalBayar2: string | null = null;

  /**
   * Pembayaran pertama masuk bayar_1.
   */
  if (pembayaran.length > 0) {
    bayar1 = pembayaran[0].nominal;
    tanggalBayar1 = pembayaran[0].tanggal;
  }

  /**
   * Pembayaran kedua dan seterusnya digabung ke bayar_2.
   */
  if (pembayaran.length > 1) {
    bayar2 = pembayaran
      .slice(1)
      .reduce(
        (total: number, item: { nominal: number }) => total + item.nominal,
        0
      );

    tanggalBayar2 = pembayaran[pembayaran.length - 1].tanggal;
  }

  const totalBayar = bayar1 + bayar2;

  let statusPembayaran = "Belum Bayar";

  if (totalBayar >= totalPO) {
    statusPembayaran = "Lunas";
  } else if (totalBayar > 0) {
    statusPembayaran = "Sebagian";
  }

  /**
   * Update hasil sinkronisasi ke PO.
   */
  await connection.query(
    `UPDATE tb_po
     SET
       bayar_1 = ?,
       tanggal_bayar_1 = ?,
       bayar_2 = ?,
       tanggal_bayar_2 = ?,
       status_pembayaran = ?
     WHERE id_po = ?`,
    [bayar1, tanggalBayar1, bayar2, tanggalBayar2, statusPembayaran, poId]
  );

  return {
    bayar1,
    tanggalBayar1,
    bayar2,
    tanggalBayar2,
    totalBayar,
    statusPembayaran,
  };
}

/**
 * ============================================================
 * EXPORT JURNAL KE EXCEL
 * ============================================================
 */
export async function exportJurnalToExcel(
  startDate?: string,
  endDate?: string
) {
  try {
    const result = await getJurnalList(startDate, endDate);

    if (!result.success) {
      throw new Error(result.message || "Gagal mengambil data jurnal");
    }

    const jurnalList = result.data;

    const workbook = new ExcelJS.Workbook();

    const worksheet = workbook.addWorksheet("Jurnal Pembukuan", {
      views: [{ showGridLines: true }],
    });

    worksheet.mergeCells("A1", "K1");

    const titleCell = worksheet.getCell("A1");

    titleCell.value = "REKAPITULASI JURNAL UMUM PEMBUKUAN";

    titleCell.font = {
      name: "Segoe UI",
      size: 14,
      bold: true,
      color: { argb: "111827" },
    };

    titleCell.alignment = {
      vertical: "middle",
      horizontal: "left",
    };

    worksheet.mergeCells("A2", "K2");

    const subtitleCell = worksheet.getCell("A2");

    const infoTanggal =
      startDate && endDate
        ? `${new Date(startDate).toLocaleDateString("id-ID")} s/d ${new Date(
          endDate
        ).toLocaleDateString("id-ID")}`
        : "Semua Periode";

    subtitleCell.value =
      `Periode: ${infoTanggal} | ` +
      `Tanggal Cetak: ${new Date().toLocaleDateString("id-ID")}`;

    subtitleCell.font = {
      name: "Segoe UI",
      size: 9,
      italic: true,
      color: { argb: "6B7280" },
    };

    worksheet.getRow(3).height = 12;

    const tableHeaders = [
      "NO Register",
      "No Referensi",
      "Penerima",
      "Tanggal",
      "Kelompok Biaya",
      "Total",
      "Jenis Biaya",
      "Nominal",
      "Detail Jenis Biaya",
      "Keterangan",
      "Detail Nominal",
    ];

    const headerRow = worksheet.getRow(4);

    headerRow.values = tableHeaders;
    headerRow.height = 26;

    headerRow.eachCell((cell) => {
      cell.fill = {
        type: "pattern",
        pattern: "solid",
        fgColor: { argb: "F4F4F5" },
      };

      cell.font = {
        name: "Segoe UI",
        size: 10,
        bold: true,
        color: { argb: "18181B" },
      };

      cell.alignment = {
        vertical: "middle",
        horizontal: "center",
      };

      cell.border = {
        top: { style: "thin", color: { argb: "A1A1AA" } },
        bottom: { style: "medium", color: { argb: "18181B" } },
        left: { style: "thin", color: { argb: "E4E4E7" } },
        right: { style: "thin", color: { argb: "E4E4E7" } },
      };
    });

    const flatRowsToRender: any[] = [];

    jurnalList.forEach((jurnal: any) => {
      const itemsToUse = jurnal.items || [];

      itemsToUse.forEach((item: any, idx: number) => {
        flatRowsToRender.push({
          isFirstInJurnal: idx === 0,
          jurnalItemsCount: itemsToUse.length,
          no_registrasi: jurnal.no_registrasi || "-",
          no_referensi: jurnal.no_referensi || "-",
          penerima: jurnal.penerima || "-",
          tanggal: jurnal.tanggal,
          kelompok_biaya: (
            item.nama_kelompok || "BIAYA OPERASIONAL"
          ).toUpperCase(),
          jenis_biaya: (item.nama_akun || "-").toUpperCase(),
          detail_jenis_biaya: (item.nama_akun || "-").toUpperCase(),
          keterangan_memo: (jurnal.keterangan || "-").toUpperCase(),
          nominal_murni: Number(item.debit) || Number(item.kredit) || 0,
        });
      });
    });

    /**
     * GROUPING
     */
    let i = 0;

    while (i < flatRowsToRender.length) {
      let j = i;

      let totalKelompok = 0;

      const currentKelompok = flatRowsToRender[i].kelompok_biaya;

      while (
        j < flatRowsToRender.length &&
        flatRowsToRender[j].kelompok_biaya === currentKelompok
      ) {
        totalKelompok += flatRowsToRender[j].nominal_murni;
        j++;
      }

      for (let k = i; k < j; k++) {
        flatRowsToRender[k].total_kelompok_value = totalKelompok;
        flatRowsToRender[k].kelompokStart = i + 5;
        flatRowsToRender[k].kelompokEnd = j + 4;
      }

      let subI = i;

      while (subI < j) {
        let subJ = subI;

        let totalJenisBiaya = 0;

        const currentJenis = flatRowsToRender[subI].jenis_biaya;

        while (
          subJ < j &&
          flatRowsToRender[subJ].jenis_biaya === currentJenis
        ) {
          totalJenisBiaya += flatRowsToRender[subJ].nominal_murni;
          subJ++;
        }

        for (let subK = subI; subK < subJ; subK++) {
          flatRowsToRender[subK].total_jenis_value = totalJenisBiaya;
          flatRowsToRender[subK].jenisStart = subI + 5;
          flatRowsToRender[subK].jenisEnd = subJ + 4;
        }

        subI = subJ;
      }

      i = j;
    }

    let currentRowIdx = 5;

    flatRowsToRender.forEach((flatRow) => {
      const row = worksheet.getRow(currentRowIdx);

      row.height = 22;

      row.values = [
        flatRow.isFirstInJurnal ? flatRow.no_registrasi : "",
        flatRow.isFirstInJurnal ? flatRow.no_referensi : "",
        flatRow.isFirstInJurnal ? flatRow.penerima : "",
        flatRow.isFirstInJurnal
          ? new Date(flatRow.tanggal).toLocaleDateString("id-ID")
          : "",
        flatRow.kelompok_biaya,
        flatRow.total_kelompok_value,
        flatRow.jenis_biaya,
        flatRow.total_jenis_value,
        flatRow.detail_jenis_biaya,
        flatRow.keterangan_memo,
        flatRow.nominal_murni,
      ];

      const lastChar = flatRow.no_registrasi.charCodeAt(
        flatRow.no_registrasi.length - 1
      );

      const cellBgColor = lastChar % 2 === 0 ? "FFFFFF" : "FBFBFC";

      for (let colIdx = 1; colIdx <= 11; colIdx++) {
        const cell = row.getCell(colIdx);

        cell.font = {
          name: "Segoe UI",
          size: 10,
          color: { argb: "27272A" },
        };

        cell.fill = {
          type: "pattern",
          pattern: "solid",
          fgColor: { argb: cellBgColor },
        };

        cell.border = {
          top: { style: "thin", color: { argb: "E4E4E7" } },
          bottom: { style: "thin", color: { argb: "E4E4E7" } },
          left: { style: "thin", color: { argb: "E4E4E7" } },
          right: { style: "thin", color: { argb: "E4E4E7" } },
        };

        if (colIdx >= 1 && colIdx <= 4) {
          cell.alignment = {
            vertical: "middle",
            horizontal: "center",
          };

          if (colIdx === 1 || colIdx === 2) {
            cell.font = {
              name: "Consolas",
              size: 9,
              bold: true,
              color: { argb: colIdx === 1 ? "1D4ED8" : "047857" },
            };
          }
        } else if (
          colIdx === 5 ||
          colIdx === 7 ||
          colIdx === 9 ||
          colIdx === 10
        ) {
          cell.alignment = {
            vertical: "middle",
            horizontal: "left",
          };
        } else if (colIdx === 6 || colIdx === 8 || colIdx === 11) {
          cell.alignment = {
            vertical: "middle",
            horizontal: "right",
          };

          cell.numFmt = '#,##0;(#,##0);"-"';
        }
      }

      currentRowIdx++;
    });

    /**
     * MERGE KELOMPOK
     */
    const processedKelompok = new Set<string>();
    const processedJenis = new Set<string>();

    flatRowsToRender.forEach((flatRow) => {
      const kStart = flatRow.kelompokStart;
      const kEnd = flatRow.kelompokEnd;
      const kKey = `${kStart}-${kEnd}`;

      if (kEnd > kStart && !processedKelompok.has(kKey)) {
        worksheet.mergeCells(`E${kStart}:E${kEnd}`);
        worksheet.mergeCells(`F${kStart}:F${kEnd}`);
        processedKelompok.add(kKey);
      }

      const jStart = flatRow.jenisStart;
      const jEnd = flatRow.jenisEnd;
      const jKey = `${jStart}-${jEnd}`;

      if (jEnd > jStart && !processedJenis.has(jKey)) {
        worksheet.mergeCells(`G${jStart}:G${jEnd}`);
        worksheet.mergeCells(`H${jStart}:H${jEnd}`);
        processedJenis.add(jKey);
      }
    });

    /**
     * MERGE HEADER JURNAL
     */
    let internalScanIdx = 5;

    flatRowsToRender.forEach((r) => {
      if (r.isFirstInJurnal && r.jurnalItemsCount > 1) {
        const subEnd = internalScanIdx + r.jurnalItemsCount - 1;

        try {
          worksheet.mergeCells(`A${internalScanIdx}:A${subEnd}`);
          worksheet.mergeCells(`B${internalScanIdx}:B${subEnd}`);
          worksheet.mergeCells(`C${internalScanIdx}:C${subEnd}`);
          worksheet.mergeCells(`D${internalScanIdx}:D${subEnd}`);
        } catch (e) { }
      }

      internalScanIdx++;
    });

    /**
     * ALIGNMENT
     */
    for (let r = 5; r < currentRowIdx; r++) {
      ["A", "B", "C", "D", "E", "F", "G", "H"].forEach((col) => {
        const targetCell = worksheet.getCell(`${col}${r}`);

        if (targetCell) {
          let hAlign: "left" | "center" | "right" = "center";

          if (col === "E" || col === "G") {
            hAlign = "left";
          }

          if (col === "F" || col === "H") {
            hAlign = "right";
          }

          targetCell.alignment = {
            vertical: "middle",
            horizontal: hAlign,
            wrapText: true,
          };
        }
      });
    }

    /**
     * GRAND TOTAL
     */
    const footerRow = worksheet.getRow(currentRowIdx);

    footerRow.height = 26;

    worksheet.mergeCells(`A${currentRowIdx}:J${currentRowIdx}`);

    const labelCell = footerRow.getCell(1);

    labelCell.value = "TOTAL KESELURUHAN LAPORAN  ";

    labelCell.font = {
      name: "Segoe UI",
      size: 10,
      bold: true,
    };

    labelCell.alignment = {
      vertical: "middle",
      horizontal: "right",
    };

    const totalFormulaCell = footerRow.getCell(11);

    totalFormulaCell.value = {
      formula: `=SUM(K5:K${currentRowIdx - 1})`,
      date1904: false,
    };

    totalFormulaCell.font = {
      name: "Segoe UI",
      size: 10,
      bold: true,
    };

    totalFormulaCell.numFmt = '#,##0;(#,##0);"-"';

    totalFormulaCell.alignment = {
      vertical: "middle",
      horizontal: "right",
    };

    for (let col = 1; col <= 11; col++) {
      const c = footerRow.getCell(col);

      c.fill = {
        type: "pattern",
        pattern: "solid",
        fgColor: { argb: "F4F4F5" },
      };

      c.border = {
        top: { style: "thin", color: { argb: "18181B" } },
        bottom: { style: "double", color: { argb: "18181B" } },
      };
    }

    /**
     * WIDTH KOLOM
     */
    worksheet.columns = [
      { width: 16 },
      { width: 16 },
      { width: 20 },
      { width: 14 },
      { width: 28 },
      { width: 16 },
      { width: 24 },
      { width: 16 },
      { width: 24 },
      { width: 26 },
      { width: 16 },
    ];

    const buffer = await workbook.xlsx.writeBuffer();

    const fileSuffix =
      startDate && endDate
        ? `${startDate}_to_${endDate}`
        : new Date().toISOString().split("T")[0];

    return {
      success: true,
      base64: Buffer.from(buffer).toString("base64"),
      fileName: `Laporan_Jurnal_Umum_${fileSuffix}.xlsx`,
    };
  } catch (error: any) {
    console.error("EXPORT_EXCEL_ERROR:", error.message);

    return {
      success: false,
      message:
        "Terjadi gangguan koneksi. Silakan refresh halaman dan coba kembali.",
      base64: null,
      fileName: "",
    };
  }
}

/**
 * ============================================================
 * GET JURNAL LIST
 * ============================================================
 */
export async function getJurnalList(
  startDate?: string,
  endDate?: string,
  page?: number,
  pageSize?: number,
  search?: string,
  sortMode?: string
) {
  try {
    const isPaginationEnabled = page !== undefined && pageSize !== undefined;

    const currentPage = Math.max(1, page || 1);

    const currentPageSize = Math.max(1, pageSize || 20);

    const offset = (currentPage - 1) * currentPageSize;

    const conditions: string[] = [];
    const params: any[] = [];

    /**
     * FILTER TANGGAL
     */
    if (startDate && startDate.trim() !== "") {
      conditions.push("DATE(j.tanggal) >= ?");
      params.push(startDate);
    }

    if (endDate && endDate.trim() !== "") {
      conditions.push("DATE(j.tanggal) <= ?");
      params.push(endDate);
    }

    /**
     * SEARCH
     */
    if (search?.trim()) {
      const searchValue = `%${search.trim()}%`;

      conditions.push(`
        (
          LOWER(j.no_registrasi) LIKE LOWER(?)
          OR LOWER(j.no_referensi) LIKE LOWER(?)
          OR LOWER(j.keterangan) LIKE LOWER(?)
          OR LOWER(p.nama_penerima) LIKE LOWER(?)
          OR LOWER(pm.nama_pemohon) LIKE LOWER(?)
          OR EXISTS (
            SELECT 1
            FROM tb_jurnal_item si
            LEFT JOIN tb_akun sa
              ON si.no_akun = sa.no_akun
            WHERE si.jurnal_id = j.id
              AND (
                LOWER(si.no_akun) LIKE LOWER(?)
                OR LOWER(sa.nama_akun) LIKE LOWER(?)
              )
          )
        )
      `);

      params.push(
        searchValue,
        searchValue,
        searchValue,
        searchValue,
        searchValue,
        searchValue,
        searchValue
      );
    }

    /**
     * FILTER & URUTAN NO. REGISTRASI (BK / BD)
     * Format: BK_001/11/26 -> prefix_nomor/bulan/tahun
     */
    const SORT_MODES: Record<string, { prefix: string; dir: "ASC" | "DESC" }> =
    {
      BK_ASC: { prefix: "BK_", dir: "ASC" },
      BK_DESC: { prefix: "BK_", dir: "DESC" },
      BD_ASC: { prefix: "BD_", dir: "ASC" },
      BD_DESC: { prefix: "BD_", dir: "DESC" },
    };

    const activeSort = sortMode ? SORT_MODES[sortMode] : undefined;

    let orderByClause = `ORDER BY j.tanggal DESC, j.id DESC`;

    if (activeSort) {
      conditions.push("LEFT(j.no_registrasi, 3) = ?");
      params.push(activeSort.prefix);

      const d = activeSort.dir;
      orderByClause = `
        ORDER BY
          RIGHT(j.no_registrasi, 2) ${d},
          CAST(
            SUBSTRING_INDEX(
              SUBSTRING_INDEX(j.no_registrasi, '_', -1),
              '/',
              1
            ) AS UNSIGNED
          ) ${d},
          j.id ${d}
      `;
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    /**
     * COUNT
     */
    const countQuery = `
      SELECT COUNT(*) AS total
      FROM tb_jurnal j
      LEFT JOIN tb_penerima p
        ON j.penerima_id = p.id
      LEFT JOIN tb_pemohon pm
        ON j.pemohon_id = pm.id
      ${whereClause}
    `;

    const [countRows]: any = await db.query(countQuery, params);

    const total = Number(countRows[0]?.total || 0);

    /**
     * SUMMARY DEBIT / KREDIT
     */
    const summaryQuery = `
      SELECT
        COALESCE(SUM(i.debit), 0) AS totalDebit,
        COALESCE(SUM(i.kredit), 0) AS totalKredit

      FROM tb_jurnal_item i

      INNER JOIN tb_jurnal j
        ON i.jurnal_id = j.id

      LEFT JOIN tb_penerima p
        ON j.penerima_id = p.id

      LEFT JOIN tb_pemohon pm
        ON j.pemohon_id = pm.id

      ${whereClause}
    `;

    /**
     * SALDO KAS / BANK
     */
    const saldoKasQuery = `
      SELECT
        COALESCE(SUM(i.debit), 0) AS totalDebitKas,
        COALESCE(SUM(i.kredit), 0) AS totalKreditKas

      FROM tb_jurnal_item i

      INNER JOIN tb_jurnal j
        ON i.jurnal_id = j.id

      WHERE i.no_akun IN (
        '11100',
        '11200'
      )

      ${startDate && startDate.trim() !== "" ? "AND DATE(j.tanggal) >= ?" : ""}

      ${endDate && endDate.trim() !== "" ? "AND DATE(j.tanggal) <= ?" : ""}
    `;

    const saldoKasParams: any[] = [];

    if (startDate && startDate.trim() !== "") {
      saldoKasParams.push(startDate);
    }

    if (endDate && endDate.trim() !== "") {
      saldoKasParams.push(endDate);
    }

    const [saldoKasRows]: any = await db.query(saldoKasQuery, saldoKasParams);

    const totalDebitKas = Number(saldoKasRows[0]?.totalDebitKas || 0);

    const totalKreditKas = Number(saldoKasRows[0]?.totalKreditKas || 0);

    const saldoKas = totalDebitKas - totalKreditKas;

    const [summaryRows]: any = await db.query(summaryQuery, params);

    const totalDebit = Number(summaryRows[0]?.totalDebit || 0);

    const totalKredit = Number(summaryRows[0]?.totalKredit || 0);

    /**
     * HEADER
     */
    let headerQuery = `
      SELECT
        j.id,

        DATE_FORMAT(
          j.tanggal,
          '%Y-%m-%d'
        ) AS tanggal,

        j.no_registrasi,
        j.no_referensi,

        p.nama_penerima AS penerima,
        j.penerima_id,

        pm.nama_pemohon AS pemohon,
        j.pemohon_id,

        j.keterangan

      FROM tb_jurnal j

      LEFT JOIN tb_penerima p
        ON j.penerima_id = p.id

      LEFT JOIN tb_pemohon pm
        ON j.pemohon_id = pm.id

      ${whereClause}

      ${orderByClause}
    `;

    const headerParams = [...params];

    if (isPaginationEnabled) {
      headerQuery += ` LIMIT ? OFFSET ?`;

      headerParams.push(currentPageSize, offset);
    }

    const [headers]: any = await db.query(headerQuery, headerParams);

    if (!headers || headers.length === 0) {
      return {
        success: true,
        data: [],
        pagination: {
          page: currentPage,
          pageSize: currentPageSize,
          total,
          totalPages: Math.ceil(total / currentPageSize),
        },
        summary: {
          totalDebit,
          totalKredit,
          isBalanced: totalDebit === totalKredit && totalDebit > 0,
          saldoKas,
        },
      };
    }

    /**
     * ITEMS
     */
    const jurnalIds = headers.map((jurnal: any) => jurnal.id);

    const placeholders = jurnalIds.map(() => "?").join(",");

    const itemQuery = `
      SELECT
        i.id,
        i.jurnal_id,
        i.no_akun,
        a.nama_akun,
        k.kelompok_biaya AS nama_kelompok,
        i.debit,
        i.kredit,
        i.keterangan

      FROM tb_jurnal_item i

      LEFT JOIN tb_akun a
        ON i.no_akun = a.no_akun

      LEFT JOIN tb_kelompok_biaya k
        ON a.kelompok_biaya_id = k.id

      WHERE i.jurnal_id IN (
        ${placeholders}
      )

      ORDER BY i.id ASC
    `;

    const [allItems]: any = await db.query(itemQuery, jurnalIds);

    /**
     * MAPPING
     */
    const itemsMap = new Map<number, any[]>();

    for (const item of allItems) {
      const jurnalId = Number(item.jurnal_id);

      if (!itemsMap.has(jurnalId)) {
        itemsMap.set(jurnalId, []);
      }

      itemsMap.get(jurnalId)!.push(item);
    }

    const structuredJurnal = headers.map((jurnal: any) => ({
      id: jurnal.id,
      tanggal: jurnal.tanggal,
      no_registrasi: jurnal.no_registrasi,
      no_referensi: jurnal.no_referensi,
      penerima: jurnal.penerima || "-",
      penerima_id: jurnal.penerima_id || null,
      pemohon: jurnal.pemohon || "-",
      pemohon_id: jurnal.pemohon_id || null,
      keterangan: jurnal.keterangan,
      items: itemsMap.get(Number(jurnal.id)) || [],
    }));

    const isBalanced = totalDebit === totalKredit && totalDebit > 0;

    return {
      success: true,
      data: structuredJurnal,
      summary: {
        totalDebit,
        totalKredit,
        isBalanced,
        saldoKas,
      },
      pagination: {
        page: currentPage,
        pageSize: currentPageSize,
        total,
        totalPages: Math.ceil(total / currentPageSize),
      },
    };
  } catch (error: any) {
    console.error("GET_JURNAL_LIST_ERROR:", error.message);

    return {
      success: false,
      data: [],
      pagination: {
        page: page || 1,
        pageSize: pageSize || 20,
        total: 0,
        totalPages: 0,
      },
      message:
        "Terjadi gangguan koneksi. Silakan refresh halaman dan coba kembali.",
    };
  }
}

/**
 * ============================================================
 * DELETE JURNAL BY HEADER
 * ============================================================
 */
export async function deleteJurnalByHeader(jurnalId: number) {
  const connection = await db.getConnection();

  let invoiceIdToUpdate: number | null = null;

  let poIdToUpdate: number | null = null;

  try {
    await connection.beginTransaction();

    /**
     * AMBIL ITEM
     * (kolom id & keterangan ditambahkan untuk snapshot activity log)
     */
    const [items]: any = await connection.query(
      `SELECT
         id,
         no_akun,
         debit,
         kredit,
         keterangan
       FROM tb_jurnal_item
       WHERE jurnal_id = ?
       ORDER BY id ASC`,
      [jurnalId]
    );

    /**
     * AMBIL HEADER + RELASI
     * (tanggal diformat di SQL supaya tidak bergeser zona waktu di log)
     */
    const [jurnalHeader]: any = await connection.query(
      `SELECT
         id,
         DATE_FORMAT(tanggal, '%Y-%m-%d') AS tanggal,
         no_registrasi,
         no_referensi,
         invoice_id,
         po_id,
         penerima_id,
         pemohon_id,
         keterangan
       FROM tb_jurnal
       WHERE id = ?`,
      [jurnalId]
    );

    if (!jurnalHeader || jurnalHeader.length === 0) {
      throw new Error("Jurnal tidak ditemukan");
    }

    invoiceIdToUpdate = jurnalHeader[0].invoice_id
      ? Number(jurnalHeader[0].invoice_id)
      : null;

    poIdToUpdate = jurnalHeader[0].po_id
      ? Number(jurnalHeader[0].po_id)
      : null;

    /**
     * REVERSAL SALDO
     */
    for (const item of items) {
      await applySaldoAkun(
        connection,
        item.no_akun,
        Number(item.debit) || 0,
        Number(item.kredit) || 0,
        true
      );
    }

    /**
     * HAPUS ITEM
     */
    await connection.query(
      `DELETE FROM tb_jurnal_item
       WHERE jurnal_id = ?`,
      [jurnalId]
    );

    /**
     * HAPUS HEADER
     */
    await connection.query(
      `DELETE FROM tb_jurnal
       WHERE id = ?`,
      [jurnalId]
    );

    /**
     * ========================================================
     * SINKRONISASI INVOICE
     * ========================================================
     */
    if (invoiceIdToUpdate) {
      const [remainingJurnals]: any = await connection.query(
        `SELECT COUNT(*) AS count
         FROM tb_jurnal
         WHERE invoice_id = ?`,
        [invoiceIdToUpdate]
      );

      const remainingCount = Number(remainingJurnals[0]?.count) || 0;

      /**
       * Jika tidak ada jurnal invoice lagi,
       * invoice ikut dihapus.
       */
      if (remainingCount === 0) {
        await connection.query(
          `DELETE FROM tb_invoice
           WHERE id = ?`,
          [invoiceIdToUpdate]
        );
      } else {
        const [remainingJurnalsDetail]: any = await connection.query(
          `SELECT
             j.id,
             j.tanggal,
             i.no_akun,
             i.debit,
             i.kredit
           FROM tb_jurnal j
           INNER JOIN tb_jurnal_item i
             ON i.jurnal_id = j.id
           WHERE j.invoice_id = ?
           ORDER BY
             j.tanggal ASC,
             j.id ASC`,
          [invoiceIdToUpdate]
        );

        const [piutangRows]: any = await connection.query(
          `SELECT
             a.no_akun
           FROM tb_akun a
           JOIN tb_kelompok_biaya k
             ON a.kelompok_biaya_id = k.id
           WHERE
             k.kelompok_biaya LIKE '%PIUTANG%'
             AND a.is_aktif = 1`
        );

        const piutangAccounts = new Set<string>(
          (piutangRows || []).map((r: any) => String(r.no_akun))
        );

        const jurnalMap = new Map<number, any[]>();

        for (const row of remainingJurnalsDetail) {
          if (!jurnalMap.has(row.id)) {
            jurnalMap.set(row.id, []);
          }

          jurnalMap.get(row.id)!.push(row);
        }

        let bayar1 = 0;
        let tglBayar1: string | null = null;

        let bayar2 = 0;
        let tglBayar2: string | null = null;

        let isFirstPayment = true;

        for (const [, jurnalItems] of jurnalMap) {
          let piutangDebit = 0;
          let piutangKredit = 0;

          for (const item of jurnalItems) {
            if (piutangAccounts.has(String(item.no_akun))) {
              piutangDebit += Number(item.debit) || 0;
              piutangKredit += Number(item.kredit) || 0;
            }
          }

          const netBayar = piutangKredit - piutangDebit;

          if (netBayar <= 0) {
            continue;
          }

          if (isFirstPayment) {
            bayar1 = netBayar;
            tglBayar1 = jurnalItems[0].tanggal;
            isFirstPayment = false;
          } else {
            bayar2 += netBayar;
            tglBayar2 = jurnalItems[0].tanggal;
          }
        }

        const [invoiceRows]: any = await connection.query(
          `SELECT total
           FROM tb_invoice
           WHERE id = ?`,
          [invoiceIdToUpdate]
        );

        const totalInv = Number(invoiceRows[0]?.total) || 0;

        const totalBayar = bayar1 + bayar2;

        const newStatus =
          totalBayar >= totalInv
            ? "Lunas"
            : totalBayar > 0
              ? "Sebagian"
              : "Belum Lunas";

        await connection.query(
          `UPDATE tb_invoice
           SET
             bayar_1 = ?,
             bayar_2 = ?,
             tanggal_bayar_1 = ?,
             tanggal_bayar_2 = ?,
             status = ?
           WHERE id = ?`,
          [bayar1, bayar2, tglBayar1, tglBayar2, newStatus, invoiceIdToUpdate]
        );
      }
    }

    /**
     * ========================================================
     * SINKRONISASI PO
     * ========================================================
     *
     * Setelah jurnal pembayaran PO dihapus,
     * hitung ulang pembayaran dari seluruh jurnal PO.
     */
    if (poIdToUpdate) {
      await syncPembayaranPO(connection, poIdToUpdate);
    }

    /**
     * ACTIVITY LOG
     * Dicatat di transaksi yang sama: kalau rollback, log ikut batal.
     */
    await catatActivityLog(connection, {
      aksi: "DELETE",
      recordId: jurnalId,
      noRegistrasi: jurnalHeader[0].no_registrasi,
      dataSebelum: { header: jurnalHeader[0], items },
      keterangan: `Jurnal ${jurnalHeader[0].no_registrasi} dihapus`,
      ...(await getLogUser()),
    });

    await connection.commit();

    /**
     * REVALIDATE
     */
    revalidatePath("/dashboard/finance/pos/jurnal");

    revalidatePath("/dashboard/finance/riwayat");

    if (invoiceIdToUpdate) {
      revalidatePath(`/dashboard/finance/invoices/${invoiceIdToUpdate}`);

      revalidatePath("/dashboard/finance/invoices");
    }

    if (poIdToUpdate) {
      revalidatePath("/dashboard/ga/purchase-order");

      revalidatePath("/dashboard/finance/pos/kasir");
    }

    return {
      success: true,
      message:
        "Satu paket transaksi jurnal berhasil dihapus & saldo master dipulihkan!",
    };
  } catch (error) {
    await connection.rollback();

    console.error("ERROR deleteJurnalByHeader:", error);

    return {
      success: false,
      message:
        error instanceof Error ? error.message : "Gagal menghapus transaksi",
    };
  } finally {
    connection.release();
  }
}

/**
 * ============================================================
 * BULK DELETE JURNAL
 * ============================================================
 *
 * Perilaku:
 *  - Satu transaksi database: kalau ada yang gagal, SEMUA batal
 *    (saldo tidak pernah setengah berubah).
 *  - Saldo akun dipulihkan memakai applySaldoAkun(..., isRevert=true),
 *    jadi aturan saldo normal, kredit-normal override (Utang Pajak dst.)
 *    dan SELALU_TAMBAH (81200) otomatis ikut.
 *  - Reversal saldo dijumlahkan per akun lalu di-update sekali per akun
 *    (lebih cepat dan urutan lock konsisten).
 *  - Invoice dan PO yang terkait disinkronkan SETELAH semua jurnal
 *    terhapus, sekali per invoice / PO.
 */

const MAKS_BULK_DELETE = 500;

/**
 * Hitung ulang status pembayaran invoice setelah jurnalnya dihapus.
 * Logikanya sama dengan yang ada di deleteJurnalByHeader.
 */
async function sinkronkanInvoiceSetelahHapus(
  connection: any,
  invoiceId: number
) {
  const [remainingJurnals]: any = await connection.query(
    `SELECT COUNT(*) AS count
     FROM tb_jurnal
     WHERE invoice_id = ?`,
    [invoiceId]
  );

  const remainingCount = Number(remainingJurnals[0]?.count) || 0;

  // Tidak ada jurnal invoice lagi: invoice ikut dihapus.
  if (remainingCount === 0) {
    await connection.query(
      `DELETE FROM tb_invoice
       WHERE id = ?`,
      [invoiceId]
    );

    return;
  }

  const [remainingJurnalsDetail]: any = await connection.query(
    `SELECT
       j.id,
       j.tanggal,
       i.no_akun,
       i.debit,
       i.kredit
     FROM tb_jurnal j
     INNER JOIN tb_jurnal_item i
       ON i.jurnal_id = j.id
     WHERE j.invoice_id = ?
     ORDER BY
       j.tanggal ASC,
       j.id ASC`,
    [invoiceId]
  );

  const [piutangRows]: any = await connection.query(
    `SELECT
       a.no_akun
     FROM tb_akun a
     JOIN tb_kelompok_biaya k
       ON a.kelompok_biaya_id = k.id
     WHERE
       k.kelompok_biaya LIKE '%PIUTANG%'
       AND a.is_aktif = 1`
  );

  const piutangAccounts = new Set<string>(
    (piutangRows || []).map((r: any) => String(r.no_akun))
  );

  const jurnalMap = new Map<number, any[]>();

  for (const row of remainingJurnalsDetail) {
    if (!jurnalMap.has(row.id)) {
      jurnalMap.set(row.id, []);
    }

    jurnalMap.get(row.id)!.push(row);
  }

  let bayar1 = 0;
  let tglBayar1: string | null = null;

  let bayar2 = 0;
  let tglBayar2: string | null = null;

  let isFirstPayment = true;

  for (const [, jurnalItems] of jurnalMap) {
    let piutangDebit = 0;
    let piutangKredit = 0;

    for (const item of jurnalItems) {
      if (piutangAccounts.has(String(item.no_akun))) {
        piutangDebit += Number(item.debit) || 0;
        piutangKredit += Number(item.kredit) || 0;
      }
    }

    const netBayar = piutangKredit - piutangDebit;

    if (netBayar <= 0) {
      continue;
    }

    if (isFirstPayment) {
      bayar1 = netBayar;
      tglBayar1 = jurnalItems[0].tanggal;
      isFirstPayment = false;
    } else {
      bayar2 += netBayar;
      tglBayar2 = jurnalItems[0].tanggal;
    }
  }

  const [invoiceRows]: any = await connection.query(
    `SELECT total
     FROM tb_invoice
     WHERE id = ?`,
    [invoiceId]
  );

  const totalInv = Number(invoiceRows[0]?.total) || 0;

  const totalBayar = bayar1 + bayar2;

  const newStatus =
    totalBayar >= totalInv
      ? "Lunas"
      : totalBayar > 0
        ? "Sebagian"
        : "Belum Lunas";

  await connection.query(
    `UPDATE tb_invoice
     SET
       bayar_1 = ?,
       bayar_2 = ?,
       tanggal_bayar_1 = ?,
       tanggal_bayar_2 = ?,
       status = ?
     WHERE id = ?`,
    [bayar1, bayar2, tglBayar1, tglBayar2, newStatus, invoiceId]
  );
}

export async function deleteJurnalBulk(jurnalIds: number[]) {
  const ids = [
    ...new Set(
      (Array.isArray(jurnalIds) ? jurnalIds : [])
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n > 0)
    ),
  ];

  if (ids.length === 0) {
    return {
      success: false,
      message: "Tidak ada jurnal yang dipilih.",
      dihapus: 0,
      dilewati: 0,
    };
  }

  if (ids.length > MAKS_BULK_DELETE) {
    return {
      success: false,
      message: `Maksimal ${MAKS_BULK_DELETE} jurnal per sekali hapus.`,
      dihapus: 0,
      dilewati: 0,
    };
  }

  const connection = await db.getConnection();

  const invoiceIds = new Set<number>();
  const poIds = new Set<number>();

  try {
    await connection.beginTransaction();

    const placeholders = ids.map(() => "?").join(",");

    /**
     * HEADER (dikunci supaya tidak dihapus / diubah proses lain
     * selagi transaksi berjalan)
     */
    const [headers]: any = await connection.query(
      `SELECT
         id,
         DATE_FORMAT(tanggal, '%Y-%m-%d') AS tanggal,
         no_registrasi,
         no_referensi,
         invoice_id,
         po_id,
         penerima_id,
         pemohon_id,
         keterangan
       FROM tb_jurnal
       WHERE id IN (${placeholders})
       ORDER BY id ASC
       FOR UPDATE`,
      ids
    );

    if (!headers || headers.length === 0) {
      await connection.rollback();

      return {
        success: false,
        message: "Jurnal yang dipilih tidak ditemukan (mungkin sudah dihapus).",
        dihapus: 0,
        dilewati: ids.length,
      };
    }

    const idsAda: number[] = headers.map((h: any) => Number(h.id));
    const placeholdersAda = idsAda.map(() => "?").join(",");

    /**
     * ITEM seluruh jurnal sekaligus
     */
    const [allItems]: any = await connection.query(
      `SELECT
         id,
         jurnal_id,
         no_akun,
         debit,
         kredit,
         keterangan
       FROM tb_jurnal_item
       WHERE jurnal_id IN (${placeholdersAda})
       ORDER BY id ASC`,
      idsAda
    );

    const itemsMap = new Map<number, any[]>();

    for (const item of allItems) {
      const jid = Number(item.jurnal_id);

      if (!itemsMap.has(jid)) {
        itemsMap.set(jid, []);
      }

      itemsMap.get(jid)!.push(item);
    }

    /**
     * REVERSAL SALDO
     * Dijumlahkan per akun. Aman karena perhitungan saldo linear
     * terhadap debit dan kredit (termasuk akun SELALU_TAMBAH).
     */
    const totalPerAkun = new Map<string, { debit: number; kredit: number }>();

    for (const item of allItems) {
      const kode = String(item.no_akun);

      const agg = totalPerAkun.get(kode) ?? { debit: 0, kredit: 0 };

      agg.debit += Number(item.debit) || 0;
      agg.kredit += Number(item.kredit) || 0;

      totalPerAkun.set(kode, agg);
    }

    // Urut berdasarkan kode akun agar urutan lock konsisten.
    const kodeAkunUrut = [...totalPerAkun.keys()].sort();

    for (const kode of kodeAkunUrut) {
      const agg = totalPerAkun.get(kode)!;

      await applySaldoAkun(connection, kode, agg.debit, agg.kredit, true);
    }

    /**
     * KUMPULKAN INVOICE / PO TERKAIT + ACTIVITY LOG
     */
    const logUser = await getLogUser();

    for (const header of headers) {
      if (header.invoice_id) {
        invoiceIds.add(Number(header.invoice_id));
      }

      if (header.po_id) {
        poIds.add(Number(header.po_id));
      }

      await catatActivityLog(connection, {
        aksi: "DELETE",
        recordId: Number(header.id),
        noRegistrasi: header.no_registrasi,
        dataSebelum: {
          header,
          items: itemsMap.get(Number(header.id)) || [],
        },
        keterangan: `Jurnal ${header.no_registrasi} dihapus (hapus massal)`,
        ...logUser,
      });
    }

    /**
     * HAPUS ITEM, LALU HEADER
     */
    await connection.query(
      `DELETE FROM tb_jurnal_item
       WHERE jurnal_id IN (${placeholdersAda})`,
      idsAda
    );

    await connection.query(
      `DELETE FROM tb_jurnal
       WHERE id IN (${placeholdersAda})`,
      idsAda
    );

    /**
     * SINKRONISASI INVOICE & PO
     * Setelah SEMUA jurnal terhapus, sekali per invoice / PO.
     */
    for (const invoiceId of invoiceIds) {
      await sinkronkanInvoiceSetelahHapus(connection, invoiceId);
    }

    for (const poId of poIds) {
      await syncPembayaranPO(connection, poId);
    }

    await connection.commit();

    revalidatePath("/dashboard/finance/pos/jurnal");
    revalidatePath("/dashboard/finance/riwayat");

    if (invoiceIds.size > 0) {
      revalidatePath("/dashboard/finance/invoices");

      for (const invoiceId of invoiceIds) {
        revalidatePath(`/dashboard/finance/invoices/${invoiceId}`);
      }
    }

    if (poIds.size > 0) {
      revalidatePath("/dashboard/ga/purchase-order");
      revalidatePath("/dashboard/finance/pos/kasir");
    }

    const dihapus = headers.length;
    const dilewati = ids.length - dihapus;

    return {
      success: true,
      message:
        `${dihapus} jurnal berhasil dihapus & saldo master dipulihkan.` +
        (dilewati > 0
          ? ` ${dilewati} jurnal dilewati karena sudah tidak ada.`
          : ""),
      dihapus,
      dilewati,
    };
  } catch (error) {
    await connection.rollback();

    console.error("ERROR deleteJurnalBulk:", error);

    return {
      success: false,
      message:
        error instanceof Error
          ? `Hapus massal dibatalkan, tidak ada data yang berubah: ${error.message}`
          : "Hapus massal dibatalkan, tidak ada data yang berubah.",
      dihapus: 0,
      dilewati: 0,
    };
  } finally {
    connection.release();
  }
}

/**
 * ============================================================
 * CREATE JURNAL UMUM
 * ============================================================
 */
export async function createJurnalUmum(payload: JurnalPayload) {
  const connection = await db.getConnection();

  try {
    await connection.beginTransaction();

    /**
     * CEK DUPLIKAT NO REGISTRASI
     */
    const [existing]: any = await connection.query(
      `SELECT id
       FROM tb_jurnal
       WHERE no_registrasi = ?
       LIMIT 1`,
      [payload.noRegistrasi]
    );

    if (existing.length > 0) {
      await connection.rollback();

      return {
        success: false,
        message: `Nomor registrasi ${payload.noRegistrasi} sudah ada di jurnal.`,
      };
    }

    /**
     * HEADER
     */
    const headerQuery = `
      INSERT INTO tb_jurnal (
        tanggal,
        no_registrasi,
        no_referensi,
        invoice_id,
        po_id,
        penerima_id,
        pemohon_id,
        keterangan
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `;

    const [headerResult]: any = await connection.query(headerQuery, [
      payload.tanggal,
      payload.noRegistrasi,
      payload.noReferensi,
      payload.invoiceId ?? null,
      payload.poId ?? null,
      payload.penerimaId ?? null,
      payload.pemohonId ?? null,
      payload.keterangan,
    ]);

    const jurnalId = headerResult.insertId;

    /**
     * ITEM
     */
    const itemQuery = `
      INSERT INTO tb_jurnal_item (
        jurnal_id,
        no_akun,
        debit,
        kredit,
        keterangan
      )
      VALUES (?, ?, ?, ?, ?)
    `;

    // Item yang benar-benar tersimpan (baris 0/0 dilewati), untuk activity log.
    const itemsTersimpan: JurnalItemPayload[] = [];

    for (const item of payload.items) {
      const debitVal = Number(item.debit) || 0;

      const kreditVal = Number(item.kredit) || 0;

      if (debitVal === 0 && kreditVal === 0) {
        continue;
      }

      await connection.query(itemQuery, [
        jurnalId,
        item.accountCode,
        debitVal,
        kreditVal,
        item.keterangan || "",
      ]);

      await applySaldoAkun(
        connection,
        item.accountCode,
        debitVal,
        kreditVal,
        false
      );

      itemsTersimpan.push({
        accountCode: item.accountCode,
        debit: debitVal,
        kredit: kreditVal,
        keterangan: item.keterangan || "",
      });
    }

    /**
     * ACTIVITY LOG
     */
    await catatActivityLog(connection, {
      aksi: payload.logAksi ?? "CREATE",
      recordId: jurnalId,
      noRegistrasi: payload.noRegistrasi,
      dataSesudah: {
        tanggal: payload.tanggal,
        noReferensi: payload.noReferensi,
        penerimaId: payload.penerimaId ?? null,
        pemohonId: payload.pemohonId ?? null,
        keterangan: payload.keterangan,
        items: itemsTersimpan,
      },
      keterangan: `Jurnal ${payload.noRegistrasi} dibuat`,
      ...(await getLogUser()),
    });

    await connection.commit();

    revalidatePath("/dashboard/finance/pos/jurnal");

    revalidatePath("/dashboard/finance/riwayat");

    return {
      success: true,
      message: "Jurnal Umum Berhasil Disimpan!",
    };
  } catch (error: any) {
    await connection.rollback();

    console.error("CREATE_JURNAL_ERROR:", error.message);

    return {
      success: false,
      message:
        "Terjadi gangguan koneksi. Silakan refresh halaman dan coba kembali.",
    };
  } finally {
    connection.release();
  }
}

/**
 * ============================================================
 * CREATE JURNAL DENGAN REFERENSI INVOICE / PO
 * ============================================================
 */
/**
 * ============================================================
 * PEMBAYARAN KOMISI (REFERENSI NOTA)
 * ============================================================
 * Debit 22100 Utang PPh 21 / Kredit Kas/Bank.
 * Status komisi dihitung dari jurnal ini (lihat app/actions/invoice.ts),
 * jadi tidak ada kolom invoice yang diubah. invoice_id sengaja dikosongkan
 * agar jurnal pembayaran tidak ikut terhapus/tertimpa saat invoice diedit.
 */
// Jurnal berisi Debit 22100 tanpa akun Piutang 12100 = pembayaran komisi.
function isJurnalPembayaranKomisi(payload: JurnalPayload) {
  const adaDebit22100 = payload.items.some(
    (item) =>
      String(item.accountCode || "").trim() === "22100" &&
      (Number(item.debit) || 0) > 0
  );
  const adaPiutang = payload.items.some(
    (item) =>
      String(item.accountCode || "").trim() === "12100" &&
      (Number(item.debit) || 0) + (Number(item.kredit) || 0) > 0
  );
  return adaDebit22100 && !adaPiutang;
}

// referensi: nomor nota atau nomor invoice yang persis (disimpan apa adanya).
async function createJurnalPembayaranKomisi(
  payload: JurnalPayload,
  referensi: string
) {
  const connection = await db.getConnection();

  try {
    await connection.beginTransaction();

    const nota = await lookupKomisiTx(connection, referensi);
    if (!nota) {
      await connection.rollback();
      return {
        success: false,
        message: `Invoice/nota "${referensi}" tidak memiliki komisi. Jurnal tidak disimpan.`,
      };
    }

    let debit22100 = 0;
    let kredit22100 = 0;
    for (const item of payload.items) {
      if (String(item.accountCode || "").trim() === "22100") {
        debit22100 += Number(item.debit) || 0;
        kredit22100 += Number(item.kredit) || 0;
      }
    }

    if (debit22100 <= 0 || kredit22100 > 0) {
      await connection.rollback();
      return {
        success: false,
        message:
          "Untuk pembayaran komisi, isi akun 22100 Utang PPh 21 di sisi Debit dan akun Kas/Bank di sisi Kredit. Transaksi dibatalkan.",
      };
    }

    const EPSILON = 1;
    if (debit22100 > nota.sisa_tagihan + EPSILON) {
      await connection.rollback();
      return {
        success: false,
        message:
          `Nominal pembayaran komisi (Rp ${debit22100.toLocaleString("id-ID")}) ` +
          `melebihi sisa komisi ${nota.nomor} (Rp ${nota.sisa_tagihan.toLocaleString("id-ID")}).`,
      };
    }

    const [headerResult]: any = await connection.query(
      `INSERT INTO tb_jurnal (
        tanggal,
        no_registrasi,
        no_referensi,
        invoice_id,
        po_id,
        penerima_id,
        pemohon_id,
        keterangan
      )
      VALUES (?, ?, ?, NULL, NULL, ?, ?, ?)`,
      [
        payload.tanggal,
        payload.noRegistrasi,
        referensi,
        payload.penerimaId ?? null,
        payload.pemohonId ?? null,
        payload.keterangan,
      ]
    );
    const jurnalId = headerResult.insertId;

    const itemsTersimpan: JurnalItemPayload[] = [];
    for (const item of payload.items) {
      const debitVal = Number(item.debit) || 0;
      const kreditVal = Number(item.kredit) || 0;
      if (debitVal === 0 && kreditVal === 0) continue;

      await connection.query(
        `INSERT INTO tb_jurnal_item (
          jurnal_id,
          no_akun,
          debit,
          kredit,
          keterangan
        )
        VALUES (?, ?, ?, ?, ?)`,
        [jurnalId, item.accountCode, debitVal, kreditVal, item.keterangan || ""]
      );
      await applySaldoAkun(
        connection,
        item.accountCode,
        debitVal,
        kreditVal,
        false
      );
      itemsTersimpan.push({
        accountCode: item.accountCode,
        debit: debitVal,
        kredit: kreditVal,
        keterangan: item.keterangan || "",
      });
    }

    await catatActivityLog(connection, {
      aksi: payload.logAksi ?? "CREATE",
      recordId: jurnalId,
      noRegistrasi: payload.noRegistrasi,
      dataSesudah: {
        tanggal: payload.tanggal,
        noReferensi: referensi,
        referensi: {
          jenis: "nota",
          nomor: nota.nomor,
          nomorInvoice: nota.nomor_invoice,
          netBayar: debit22100,
        },
        penerimaId: payload.penerimaId ?? null,
        pemohonId: payload.pemohonId ?? null,
        keterangan: payload.keterangan,
        items: itemsTersimpan,
      },
      keterangan: `Jurnal ${payload.noRegistrasi} dibuat (pembayaran komisi ${nota.nomor})`,
      ...(await getLogUser()),
    });

    await connection.commit();

    revalidatePath("/dashboard/finance/pos/jurnal");
    revalidatePath("/dashboard/finance/riwayat");
    revalidatePath("/dashboard/finance/invoices");

    const lunas = debit22100 + EPSILON >= nota.sisa_tagihan;
    return {
      success: true,
      message:
        `Jurnal tersimpan. Pembayaran komisi ${nota.nomor} ` +
        `Rp ${debit22100.toLocaleString("id-ID")}` +
        (lunas ? " — komisi LUNAS." : " — komisi belum lunas."),
    };
  } catch (error: any) {
    await connection.rollback();
    console.error("CREATE_JURNAL_KOMISI_ERROR:", error);
    return {
      success: false,
      message: error.message || "Gagal menyimpan jurnal pembayaran komisi.",
    };
  } finally {
    connection.release();
  }
}

export async function createJurnalDenganReferensiInvoiceOnly(
  payload: JurnalPayload
) {
  const lookup = await lookupReferensi(payload.noReferensi || "");

  /**
   * Jika referensi kosong, pertahankan perilaku
   * jurnal umum untuk pemanggilan yang memang
   * tidak menggunakan referensi invoice atau PO.
   */
  if (!payload.noReferensi?.trim()) {
    return await createJurnalUmum(payload);
  }

  /**
   * Pembayaran komisi dengan referensi nomor nota.
   */
  if (lookup.found === "nota") {
    return await createJurnalPembayaranKomisi(payload, lookup.data.nomor);
  }

  /**
   * Pembayaran komisi dengan referensi nomor invoice:
   * dibedakan dari pembayaran piutang lewat akunnya
   * (Debit 22100, tanpa akun Piutang 12100).
   */
  if (lookup.found === "invoice" && isJurnalPembayaranKomisi(payload)) {
    return await createJurnalPembayaranKomisi(payload, lookup.data.nomor);
  }

  /**
   * Jika referensi diisi tetapi tidak ditemukan,
   * jangan menyimpan jurnal sebagai jurnal umum.
   */
  if (lookup.found !== "invoice" && lookup.found !== "po") {
    return {
      success: false,
      message:
        `Referensi "${payload.noReferensi}" tidak ditemukan sebagai invoice atau PO. ` +
        "Jurnal tidak disimpan.",
    };
  }

  const connection = await db.getConnection();

  try {
    await connection.beginTransaction();

    let targetAkunKeyword = "PIUTANG";

    let refId = 0;
    let refNomor = "";
    let totalRef = 0;

    let bayar1Lama = 0;
    let bayar2Lama = 0;

    let newStatus = "";

    /**
     * ========================================================
     * INVOICE
     * ========================================================
     */
    if (lookup.found === "invoice") {
      const invLookup = lookup.data;

      const [invoiceRows]: any = await connection.query(
        `SELECT
           id,
           total,
           bayar_1,
           bayar_2,
           status
         FROM tb_invoice
         WHERE nomor_invoice = ?
         LIMIT 1`,
        [invLookup.nomor]
      );

      if (!Array.isArray(invoiceRows) || invoiceRows.length === 0) {
        throw new Error("Invoice tidak ditemukan di database");
      }

      const invoice = invoiceRows[0];

      refId = Number(invoice.id);

      totalRef = Number(invoice.total) || 0;

      bayar1Lama = Number(invoice.bayar_1) || 0;

      bayar2Lama = Number(invoice.bayar_2) || 0;

      refNomor = invLookup.nomor;

      targetAkunKeyword = "PIUTANG";
    } else {
      /**
       * ========================================================
       * PO
       * ========================================================
       */
      const poLookup = lookup.data;

      const [poRows]: any = await connection.query(
        `SELECT
           id_po,
           total_harga,
           bayar_1,
           bayar_2,
           status_pembayaran
         FROM tb_po
         WHERE nomor_po = ?
         LIMIT 1`,
        [poLookup.nomor]
      );

      if (!Array.isArray(poRows) || poRows.length === 0) {
        throw new Error("Purchase Order tidak ditemukan di database");
      }

      const po = poRows[0];

      refId = Number(po.id_po);

      totalRef = Number(po.total_harga) || 0;

      bayar1Lama = Number(po.bayar_1) || 0;

      bayar2Lama = Number(po.bayar_2) || 0;

      refNomor = poLookup.nomor;

      targetAkunKeyword = "UTANG";
    }

    /**
     * ========================================================
     * CARI AKUN TARGET
     * ========================================================
     */
    const [targetRows]: any =
      lookup.found === "invoice"
        ? await connection.query(
          `SELECT no_akun
             FROM tb_akun
             WHERE no_akun = ?
               AND is_aktif = 1`,
          ["12100"]
        )
        : await connection.query(
          `SELECT a.no_akun
             FROM tb_akun a
             JOIN tb_kelompok_biaya k
               ON a.kelompok_biaya_id = k.id
             WHERE k.kelompok_biaya LIKE ?
               AND a.is_aktif = 1`,
          [`%${targetAkunKeyword}%`]
        );

    const targetAccounts = new Set<string>(
      (targetRows || []).map((r: any) => String(r.no_akun))
    );

    /**
     * HITUNG POSISI TARGET
     */
    let targetDebit = 0;
    let targetKredit = 0;

    for (const item of payload.items) {
      const kode = String(item.accountCode || "").trim();

      if (targetAccounts.has(kode)) {
        targetDebit += Number(item.debit) || 0;

        targetKredit += Number(item.kredit) || 0;
      }
    }

    /**
     * HARUS ADA AKUN TARGET
     */
    if (targetKredit === 0 && targetDebit === 0) {
      await connection.rollback();

      return {
        success: false,
        message:
          (lookup.found === "invoice"
            ? "Untuk transaksi yang terhubung ke invoice, harap isi akun Piutang (Debit atau Kredit)!"
            : "Untuk transaksi yang terhubung ke PO, harap isi akun Utang (Debit atau Kredit)!") +
          " Transaksi dibatalkan.",
      };
    }

    /**
     * ========================================================
     * HITUNG NET PEMBAYARAN
     * ========================================================
     *
     * Invoice:
     * Kredit Piutang = pembayaran
     *
     * PO:
     * Debit Utang = pembayaran
     */
    const netBayar =
      targetAkunKeyword === "PIUTANG"
        ? targetKredit - targetDebit
        : targetDebit - targetKredit;

    const isPembayaran = netBayar > 0;

    /**
     * ========================================================
     * VALIDASI OVERPAYMENT
     * ========================================================
     */
    if (isPembayaran) {
      const sisaTagihan = totalRef - bayar1Lama - bayar2Lama;

      const EPSILON = 1;

      if (netBayar > sisaTagihan + EPSILON) {
        await connection.rollback();

        const jenisRef = lookup.found === "invoice" ? "invoice" : "PO";

        return {
          success: false,
          message:
            `Nominal pembayaran (Rp ${netBayar.toLocaleString(
              "id-ID"
            )}) melebihi sisa tagihan ${jenisRef} ` +
            `${refNomor} (Rp ${sisaTagihan.toLocaleString("id-ID")}). ` +
            `Mohon periksa kembali nominal debit/kredit yang diinput.`,
        };
      }
    }

    /**
     * ========================================================
     * INSERT HEADER
     * ========================================================
     */
    const headerQuery = `
      INSERT INTO tb_jurnal (
        tanggal,
        no_registrasi,
        no_referensi,
        invoice_id,
        po_id,
        penerima_id,
        pemohon_id,
        keterangan
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `;

    const [headerResult]: any = await connection.query(headerQuery, [
      payload.tanggal,
      payload.noRegistrasi,
      payload.noReferensi,
      lookup.found === "invoice" ? refId : null,
      lookup.found === "po" ? refId : null,
      payload.penerimaId ?? null,
      payload.pemohonId ?? null,
      payload.keterangan,
    ]);

    const jurnalId = headerResult.insertId;

    /**
     * ========================================================
     * INSERT ITEM + UPDATE SALDO
     * ========================================================
     */
    const itemQuery = `
      INSERT INTO tb_jurnal_item (
        jurnal_id,
        no_akun,
        debit,
        kredit,
        keterangan
      )
      VALUES (?, ?, ?, ?, ?)
    `;

    // Item yang benar-benar tersimpan (baris 0/0 dilewati), untuk activity log.
    const itemsTersimpan: JurnalItemPayload[] = [];

    for (const item of payload.items) {
      const debitVal = Number(item.debit) || 0;

      const kreditVal = Number(item.kredit) || 0;

      if (debitVal === 0 && kreditVal === 0) {
        continue;
      }

      await connection.query(itemQuery, [
        jurnalId,
        item.accountCode,
        debitVal,
        kreditVal,
        item.keterangan || "",
      ]);

      await applySaldoAkun(
        connection,
        item.accountCode,
        debitVal,
        kreditVal,
        false
      );

      itemsTersimpan.push({
        accountCode: item.accountCode,
        debit: debitVal,
        kredit: kreditVal,
        keterangan: item.keterangan || "",
      });
    }

    /**
     * ========================================================
     * ACTIVITY LOG
     * ========================================================
     * Dicatat sekali di sini, sebelum cabang invoice / PO,
     * supaya semua jalur commit di bawah otomatis tercakup.
     */
    await catatActivityLog(connection, {
      aksi: payload.logAksi ?? "CREATE",
      recordId: jurnalId,
      noRegistrasi: payload.noRegistrasi,
      dataSesudah: {
        tanggal: payload.tanggal,
        noReferensi: payload.noReferensi,
        referensi: {
          jenis: lookup.found, // "invoice" | "po"
          id: refId,
          nomor: refNomor,
          isPembayaran,
          netBayar,
        },
        penerimaId: payload.penerimaId ?? null,
        pemohonId: payload.pemohonId ?? null,
        keterangan: payload.keterangan,
        items: itemsTersimpan,
      },
      keterangan: `Jurnal ${payload.noRegistrasi} dibuat (ref ${lookup.found} ${refNomor})`,
      ...(await getLogUser()),
    });

    /**
     * ========================================================
     * INVOICE
     * ========================================================
     */
    if (lookup.found === "invoice") {
      /**
       * Bukan pembayaran.
       * Piutang Debit = menambah piutang.
       */
      if (!isPembayaran) {
        await connection.commit();

        revalidatePath("/dashboard/finance/pos/jurnal");

        revalidatePath("/dashboard/finance/riwayat");

        revalidatePath("/dashboard/finance/invoices");

        revalidatePath(`/dashboard/finance/invoices/${refId}`);

        return {
          success: true,
          message:
            `Jurnal tersimpan & tetap terhubung ke invoice ${refNomor}. ` +
            `Piutang bertambah (Debit), status pembayaran invoice tidak diubah.`,
        };
      }

      /**
       * PEMBAYARAN INVOICE
       */
      const totalBayarSetelah = bayar1Lama + bayar2Lama + netBayar;

      const isLunas = totalBayarSetelah >= totalRef;

      newStatus = isLunas ? "Lunas" : "Sebagian";

      if (bayar1Lama === 0) {
        await connection.query(
          `UPDATE tb_invoice
           SET
             bayar_1 = ?,
             tanggal_bayar_1 = ?,
             status = ?
           WHERE id = ?`,
          [netBayar, payload.tanggal, newStatus, refId]
        );
      } else {
        await connection.query(
          `UPDATE tb_invoice
           SET
             bayar_2 = bayar_2 + ?,
             tanggal_bayar_2 = ?,
             status = ?
           WHERE id = ?`,
          [netBayar, payload.tanggal, newStatus, refId]
        );
      }

      await connection.commit();

      revalidatePath("/dashboard/finance/pos/jurnal");

      revalidatePath("/dashboard/finance/riwayat");

      revalidatePath("/dashboard/finance/invoices");

      revalidatePath(`/dashboard/finance/invoices/${refId}`);

      return {
        success: true,
        message:
          `Jurnal tersimpan & invoice ${refNomor} diperbarui ke status "${newStatus}". ` +
          `(Net bayar: Rp ${netBayar.toLocaleString("id-ID")})`,
      };
    } else {
      /**
       * ========================================================
       * PO
       * ========================================================
       */

      /**
       * Bukan pembayaran.
       * Utang Kredit = menambah utang.
       */
      if (!isPembayaran) {
        /**
         * Walaupun bukan pembayaran,
         * tetap sinkronkan agar nilai tb_po
         * konsisten dengan jurnal.
         */
        await syncPembayaranPO(connection, refId);

        await connection.commit();

        revalidatePath("/dashboard/finance/pos/jurnal");

        revalidatePath("/dashboard/finance/riwayat");

        revalidatePath("/dashboard/ga/purchase-order");

        revalidatePath("/dashboard/finance/pos/kasir");

        return {
          success: true,
          message:
            `Jurnal tersimpan & tetap terhubung ke PO ${refNomor}. ` +
            `Utang bertambah (Kredit), status pembayaran PO tidak diubah.`,
        };
      }

      /**
       * ======================================================
       * PEMBAYARAN PO
       * ======================================================
       *
       * Setelah jurnal dibuat, hitung ulang dari seluruh jurnal
       * menggunakan syncPembayaranPO().
       */
      const hasilSync = await syncPembayaranPO(connection, refId);

      newStatus = hasilSync.statusPembayaran;

      await connection.commit();

      revalidatePath("/dashboard/finance/pos/jurnal");

      revalidatePath("/dashboard/finance/riwayat");

      revalidatePath("/dashboard/ga/purchase-order");

      revalidatePath("/dashboard/finance/pos/kasir");

      return {
        success: true,
        message:
          `Jurnal tersimpan & PO ${refNomor} diperbarui ke status "${newStatus}". ` +
          `(Net bayar: Rp ${netBayar.toLocaleString("id-ID")})`,
      };
    }
  } catch (error: any) {
    await connection.rollback();

    console.error("CREATE_JURNAL_DGN_REFENS_ERROR:", error.message);

    return {
      success: false,
      message:
        "Terjadi gangguan koneksi. Silakan refresh halaman dan coba kembali.",
    };
  } finally {
    connection.release();
  }
}

/**
 * ============================================================
 * GET AKUN BERDASARKAN KELOMPOK
 * ============================================================
 */
export async function getAkunByKelompok(kelompokBiaya: string): Promise<{
  no_akun: string;
  nama_akun: string;
  nama_kelompok: string;
} | null> {
  try {
    const [rows]: any = await db.query(
      `SELECT
         a.no_akun,
         a.nama_akun,
         k.kelompok_biaya AS nama_kelompok
       FROM tb_akun a
       JOIN tb_kelompok_biaya k
         ON a.kelompok_biaya_id = k.id
       WHERE
         k.kelompok_biaya LIKE ?
         AND a.is_aktif = 1
       ORDER BY a.no_akun ASC
       LIMIT 1`,
      [`%${kelompokBiaya}%`]
    );

    if (Array.isArray(rows) && rows.length > 0) {
      return {
        no_akun: String(rows[0].no_akun),
        nama_akun: String(rows[0].nama_akun),
        nama_kelompok: String(rows[0].nama_kelompok || kelompokBiaya),
      };
    }

    return null;
  } catch (error: any) {
    console.error("GET_AKUN_BY_KELOMPOK_ERROR:", error.message);

    return null;
  }
}

/**
 * ============================================================
 * GENERATE NO REGISTRASI OTOMATIS
 * ============================================================
 */
export async function generateNoRegistrasiOtomatis(
  type: "BK" | "BD" | "KK" | "KD"
) {
  try {
    const sekarang = new Date();

    const bulan = String(sekarang.getMonth() + 1).padStart(2, "0");

    const tahunShort = String(sekarang.getFullYear()).slice(-2);

    const pattern = `${type}_%/%/${tahunShort}`;

    const query = `
      SELECT no_registrasi
      FROM tb_jurnal
      WHERE no_registrasi LIKE ?
      ORDER BY id DESC
      LIMIT 1
    `;

    const [rows]: any = await db.query(query, [pattern]);

    let nomorUrutBaru = 1;

    if (rows.length > 0) {
      const noRegTerakhir = rows[0].no_registrasi;

      const match = noRegTerakhir.match(new RegExp(`${type}_(\\d+)\\/`));

      if (match && match[1]) {
        nomorUrutBaru = (parseInt(match[1], 10) || 0) + 1;
      }
    }

    const stringNomorUrut = String(nomorUrutBaru).padStart(3, "0");

    const noRegistrasiOtomatis = `${type}_${stringNomorUrut}/${bulan}/${tahunShort}`;

    return {
      success: true,
      code: noRegistrasiOtomatis,
    };
  } catch (error: any) {
    console.error("GENERATE_NO_REG_ERROR:", error.message);

    return {
      success: false,
      code: "",
      message:
        "Terjadi gangguan koneksi. Silakan refresh halaman dan coba kembali.",
    };
  }
}