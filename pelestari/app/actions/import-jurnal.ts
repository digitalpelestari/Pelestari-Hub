"use server";

import ExcelJS from "exceljs";
import { db } from "@/lib/db";
import { revalidatePath } from "next/cache";
import {
    createJurnalUmum,
    createJurnalDenganReferensiInvoiceOnly,
} from "@/app/actions/jurnal";
import type {
    ImportPreviewRow,
    ImportPreviewResult,
} from "@/app/actions/import-jurnal.types";
import { catatActivityLog, getLogUser } from "@/lib/activityLog";

/* ============================================================
 * MAPPING REKENING -> AKUN KAS/BANK
 * ============================================================ */
const NAMA_PENERIMA_CI = "PT Peduli Lestari Indonesia";
const REKENING_MAPPING: Record<string, string> = {
    pasif: "11300",
    aktif: "11200",
    pelatihan: "99-0001",
};

const AKUN_KAS_KECIL = "11100";
const AKUN_PIUTANG_USAHA = "12100";

/* ============================================================
 * HELPER: BACA EXCEL BERDASARKAN PREFIX NO REGISTER
 *
 *   BD_...  -> CI  (pemasukan)
 *   BK_...  -> CO  (pengeluaran)
 *   KK_...  -> KK  (petty cash)
 *
 * Nama sheet tidak lagi dipakai. Semua sheet dibaca, lalu tiap
 * baris diklasifikasikan dari prefix nomor register-nya.
 * ============================================================ */

type JenisJurnal = "CI" | "CO" | "KK";

const PREFIX_JENIS: Record<string, JenisJurnal> = {
    BD: "CI",
    BK: "CO",
    KK: "KK",
};

// Berhenti membaca sheet setelah sekian baris berturut-turut tanpa nomor
// register. Mencegah file dengan jutaan baris kosong berformat membuat
// server macet / kehabisan memori.
const MAKS_BARIS_KOSONG_BERTURUT = 200;

function detectJenisFromRegister(noRegistrasi: string): JenisJurnal | null {
    const m = noRegistrasi
        .trim()
        .toUpperCase()
        .match(/^(BD|BK|KK)[_\-\s]/);

    return m ? PREFIX_JENIS[m[1]] : null;
}

function normalizeHeader(value: unknown): string {
    return String(value ?? "")
        .trim()
        .toLowerCase()
        .replace(/[.\s_-]+/g, " ");
}

const HEADER_NO_REGISTER = [
    "nomor register",
    "no register",
    "nomor registrasi",
    "no registrasi",
];

// Versi aman: tidak melempar error. Sheet tanpa header (cover, rekap) dilewati.
function tryFindHeaderRowIndex(worksheet: ExcelJS.Worksheet): number {
    for (let r = 1; r <= 10; r++) {
        let found = false;

        worksheet.getRow(r).eachCell((cell) => {
            if (HEADER_NO_REGISTER.includes(normalizeHeader(cell.value))) {
                found = true;
            }
        });

        if (found) return r;
    }

    return -1;
}

function buildHeaderMap(
    worksheet: ExcelJS.Worksheet,
    headerRowIdx: number
): Map<string, number> {
    const map = new Map<string, number>();
    const row = worksheet.getRow(headerRowIdx);

    row.eachCell((cell, colNumber) => {
        const key = normalizeHeader(cell.value);

        if (key) {
            map.set(key, colNumber);
        }
    });

    return map;
}

function getCellValue(
    row: ExcelJS.Row,
    headerMap: Map<string, number>,
    ...headerNames: string[]
): any {
    for (const name of headerNames) {
        const col = headerMap.get(normalizeHeader(name));

        if (col !== undefined) {
            const val = row.getCell(col).value;

            if (
                val !== null &&
                val !== undefined &&
                String(val).trim() !== ""
            ) {
                return val;
            }
        }
    }

    return null;
}

function toDateString(value: any): string | null {
    if (!value) return null;

    const date = value instanceof Date ? value : new Date(value);

    if (isNaN(date.getTime())) return null;

    return date.toISOString().slice(0, 10);
}

function toNumber(value: any): number {
    if (value === null || value === undefined) return 0;

    if (typeof value === "number") return value;

    if (typeof value === "object" && (value as any).result !== undefined) {
        return toNumber((value as any).result);
    }

    const cleaned = String(value).replace(/[^0-9.-]/g, "");

    return Number(cleaned) || 0;
}

function toText(value: any): string {
    if (value === null || value === undefined) {
        return "";
    }

    if (typeof value === "object") {
        if (value.result !== undefined) {
            return String(value.result).trim();
        }

        if (Array.isArray(value.richText)) {
            return value.richText
                .map((item: any) => item.text || "")
                .join("")
                .trim();
        }

        if (value.text !== undefined) {
            return String(value.text).trim();
        }

        if (value.hyperlink !== undefined) {
            return String(value.text ?? value.hyperlink).trim();
        }
    }

    return String(value).trim();
}

interface BarisExcel {
    sheet: ExcelJS.Worksheet;
    headerMap: Map<string, number>;
    row: ExcelJS.Row;
    r: number;
    noRegistrasi: string;
}

function collectRowsByRegisterPrefix(
    workbook: ExcelJS.Workbook
): Record<JenisJurnal, BarisExcel[]> {
    const hasil: Record<JenisJurnal, BarisExcel[]> = {
        CI: [],
        CO: [],
        KK: [],
    };

    for (const sheet of workbook.worksheets) {
        const headerRowIdx = tryFindHeaderRowIndex(sheet);

        if (headerRowIdx < 0) {
            console.log(
                `SHEET DILEWATI (tanpa header register): ${sheet.name}`
            );
            continue;
        }

        const headerMap = buildHeaderMap(sheet, headerRowIdx);

        let kosongBerturut = 0;

        for (let r = headerRowIdx + 1; r <= sheet.rowCount; r++) {
            const row = sheet.getRow(r);

            const noRegistrasi = toText(
                getCellValue(row, headerMap, ...HEADER_NO_REGISTER)
            );

            if (!noRegistrasi) {
                kosongBerturut++;

                if (kosongBerturut >= MAKS_BARIS_KOSONG_BERTURUT) {
                    console.log(
                        `BERHENTI BACA SHEET ${sheet.name} di baris ${r} ` +
                        `(${MAKS_BARIS_KOSONG_BERTURUT} baris kosong berturut-turut)`
                    );
                    break;
                }

                continue;
            }

            kosongBerturut = 0;

            const jenis = detectJenisFromRegister(noRegistrasi);

            if (!jenis) {
                console.log(
                    `BARIS DIABAIKAN (prefix tidak dikenal): ${sheet.name} baris ${r} -> "${noRegistrasi}"`
                );
                continue;
            }

            hasil[jenis].push({ sheet, headerMap, row, r, noRegistrasi });
        }
    }

    return hasil;
}

/* ============================================================
 * HELPER: AKUN PIUTANG (CI)
 * ============================================================ */

/**
 * Tentukan piutang berdasarkan kolom terkait transaksi, bukan default
 * Piutang Usaha jika ada indikasi pegawai.
 * Nama akun dan nomor akun tetap diambil dari COA aktif (tb_akun).
 */
function resolveAkunPiutang(
    akunRows: any[],
    sumber: string,
    jenisPiutangExcel: string
): {
    noAkun: string | null;
    namaAkun: string | null;
    skor: number | null;
    jenis: "pegawai" | "usaha";
} {
    const teks = normalizeHeader(sumber);
    const jenisPiutang = normalizeHeader(jenisPiutangExcel);
    // Mendeteksi "Pegawai" / "Karyawan" tanpa harus diawali "Piutang".
    // Juga mendukung penulisan "Piutang Kpd Pegawai" / "Piutang pada Pegawai".
    const penandaPegawai = /\b(pegawai|karyawan|employee|staff)\b/i;
    const isPiutangPegawai =
        penandaPegawai.test(jenisPiutang) ||
        penandaPegawai.test(teks);

    const akunPiutang = akunRows.filter((akun: any) =>
        /\bpiutang\b/i.test(normalizeHeader(akun?.nama_akun))
    );

    if (isPiutangPegawai) {
        const akunPegawai = akunPiutang.find((akun: any) =>
            penandaPegawai.test(normalizeHeader(akun?.nama_akun))
        );

        // Jangan fallback ke Piutang Usaha saat akun pegawai tidak ditemukan.
        return {
            noAkun:
                akunPegawai?.no_akun != null
                    ? String(akunPegawai.no_akun)
                    : null,
            namaAkun: akunPegawai?.nama_akun || null,
            skor: akunPegawai ? 1 : null,
            jenis: "pegawai",
        };
    }

    const akunUsaha = akunPiutang.find((akun: any) =>
        /\bpiutang\s+usaha\b/i.test(normalizeHeader(akun?.nama_akun))
    );

    return {
        noAkun:
            akunUsaha?.no_akun != null
                ? String(akunUsaha.no_akun)
                : AKUN_PIUTANG_USAHA,
        namaAkun: akunUsaha?.nama_akun || "Piutang Usaha",
        skor: 1,
        jenis: "usaha",
    };
}

/* ============================================================
 * HELPER: AKUN LAWAN UNTUK CO DAN PETTY CASH (KK)
 *
 * "Kelompok Biaya" = nama kelompok (mis. Biaya Operasional Kantor,
 *                    Utang Pajak, Utang Beban Operasional)
 * "Jenis Biaya"    = nama akun (mis. ATK, Utang PPh 21)
 *
 * Nama akun yang sama ada di banyak kelompok (ATK, Ekspedisi,
 * Kendaraan dan Transportasi), jadi akun dicari DI DALAM kelompok
 * yang cocok.
 *
 * PENCOCOKAN HARUS PERSIS (fuzzy / includes dimatikan). Perbedaan
 * huruf besar/kecil dan spasi ganda masih ditoleransi lewat norm().
 * Kalau kelompok atau jenis biaya tidak sama dengan sistem, hasilnya
 * null dan baris dilewati.
 * ============================================================ */

const norm = (s: unknown) =>
    String(s ?? "").trim().toLowerCase().replace(/\s+/g, " ");

function cariAkunBeban(
    kelompokBiaya: string,
    jenisBiaya: string,
    kelompokRows: any[],
    akunRows: any[]
): { noAkun: string; namaAkun: string; skor: number } | null {
    const namaAkunCari = jenisBiaya || "";

    if (!namaAkunCari) return null;

    const kn = norm(kelompokBiaya);

    // Kelompok biaya wajib terisi dan sama persis.
    if (!kn) return null;

    const kelompok =
        kelompokRows.find((k: any) => norm(k?.kelompok_biaya) === kn) ?? null;

    if (!kelompok) return null;

    // Jenis biaya wajib sama persis di dalam kelompok tersebut.
    const an = norm(namaAkunCari);

    const persis = akunRows.find(
        (a: any) =>
            norm(a?.nama_kelompok) === kn && norm(a?.nama_akun) === an
    );

    if (!persis) return null;

    return {
        noAkun: String(persis.no_akun),
        namaAkun: persis.nama_akun,
        skor: 1,
    };
}

/* ============================================================
 * HELPER: CEK NO REGISTER YANG SUDAH ADA DI JURNAL
 *
 * SESUAIKAN dua konstanta di bawah dengan tabel/kolom yang dipakai
 * createJurnalUmum saat menghasilkan pesan "sudah ada di jurnal".
 * ============================================================ */

const TABEL_JURNAL = "tb_jurnal";
const KOLOM_NO_REGISTRASI = "no_registrasi";

const normNo = (s: unknown) => String(s ?? "").trim().toLowerCase();

async function ambilNoRegistrasiSudahAda(
    daftarNo: string[]
): Promise<Set<string>> {
    const hasil = new Set<string>();

    const unik = [
        ...new Set(
            daftarNo.map((n) => String(n ?? "").trim()).filter(Boolean)
        ),
    ];

    try {
        for (let i = 0; i < unik.length; i += 500) {
            const potongan = unik.slice(i, i + 500);

            const [rows]: any = await db.query(
                `SELECT DISTINCT ${KOLOM_NO_REGISTRASI} AS no_reg
                 FROM ${TABEL_JURNAL}
                 WHERE ${KOLOM_NO_REGISTRASI} IN (?)`,
                [potongan]
            );

            for (const r of rows) {
                hasil.add(normNo(r.no_reg));
            }
        }
    } catch (err) {
        // Jangan menggagalkan preview/impor kalau pengecekan ini error.
        // createJurnalUmum tetap menolak duplikat saat penyimpanan.
        console.error(
            "ambilNoRegistrasiSudahAda gagal (cek TABEL_JURNAL / KOLOM_NO_REGISTRASI):",
            err
        );
    }

    return hasil;
}

/* ============================================================
 * HELPER: CO (JURNAL LENGKAP DEBIT/KREDIT PER BARIS)
 * ============================================================ */

// Toleransi selisih pembulatan saat membandingkan debit dan kredit.
const TOLERANSI_SELISIH = 0.005;

// Baris preview + field debit/kredit khusus CO.
// Didefinisikan di sini supaya import-jurnal.types.ts tidak wajib diubah.
type BarisPreview = ImportPreviewRow & { debit?: number; kredit?: number };

type EvaluasiJurnalCo =
    | { status: "seimbang"; totalDebit: number; totalKredit: number }
    | {
        status: "bank_otomatis";
        totalDebit: number;
        totalKredit: number;
        noAkunKasBank: string;
    }
    | {
        status: "register_bank";
        totalDebit: number;
        totalKredit: number;
        noAkunKasBank: string;
    }
    | {
        status: "tidak_valid";
        totalDebit: number;
        totalKredit: number;
        alasan: string;
    };

/**
 * Tentukan perlakuan satu jurnal CO (satu nomor register):
 *  - debit = kredit            -> dipakai apa adanya
 *  - hanya ada sisi debit      -> baris bank ditambah otomatis di sisi kredit
 *                                 (akun dari kolom Rekening)
 *  - hanya ada sisi kredit     -> format register bank (Kredit = uang keluar
 *                                 dari bank): akun lawan di-Debit, bank di-Kredit
 *                                 (akun dari kolom Rekening)
 *  - selain itu                -> tidak valid, jurnal dilewati
 */
function evaluasiJurnalCo(
    grup: BarisPreview[],
    noRegistrasi: string
): EvaluasiJurnalCo {
    const totalDebit = grup.reduce((s, p) => s + (p.debit ?? 0), 0);
    const totalKredit = grup.reduce((s, p) => s + (p.kredit ?? 0), 0);

    if (Math.abs(totalDebit - totalKredit) <= TOLERANSI_SELISIH) {
        return { status: "seimbang", totalDebit, totalKredit };
    }

    if (totalKredit <= TOLERANSI_SELISIH && totalDebit > 0) {
        const noAkunKasBank =
            grup.map((p) => p.noAkunKasBank).find((v) => !!v) ?? null;

        if (!noAkunKasBank) {
            return {
                status: "tidak_valid",
                totalDebit,
                totalKredit,
                alasan: `Jurnal ${noRegistrasi} hanya berisi debit sehingga butuh baris bank otomatis, tetapi Rekening kosong / belum dimapping ke akun Kas/Bank`,
            };
        }

        return {
            status: "bank_otomatis",
            totalDebit,
            totalKredit,
            noAkunKasBank,
        };
    }

    // Register bank: hanya ada Kredit (uang keluar dari bank).
    // Akun lawan = Debit, bank (dari kolom Rekening) = Kredit.
    if (totalDebit <= TOLERANSI_SELISIH && totalKredit > 0) {
        const noAkunKasBank =
            grup.map((p) => p.noAkunKasBank).find((v) => !!v) ?? null;

        if (!noAkunKasBank) {
            return {
                status: "tidak_valid",
                totalDebit,
                totalKredit,
                alasan: `Jurnal ${noRegistrasi}: Rekening kosong / belum dimapping ke akun Kas/Bank`,
            };
        }

        return {
            status: "register_bank",
            totalDebit,
            totalKredit,
            noAkunKasBank,
        };
    }

    return {
        status: "tidak_valid",
        totalDebit,
        totalKredit,
        alasan: `Jurnal ${noRegistrasi} tidak seimbang: total debit ${totalDebit}, total kredit ${totalKredit}`,
    };
}

interface CoRaw {
    sheet: ExcelJS.Worksheet;
    r: number;
    noRegistrasi: string;
    tanggal: string | null;
    rekeningExcel: string;
    penerima: string;
    pemohon: string;
    debit: number;
    kredit: number;
    keterangan: string;
    kelompokBiaya: string;
    jenisBiaya: string;
}

// Nilai pertama yang tidak kosong dalam satu grup nomor register.
function nilaiPertama(
    grup: CoRaw[],
    ambil: (g: CoRaw) => string | null
): string {
    return grup.map(ambil).find((v) => !!v && String(v).trim() !== "") ?? "";
}

/* ============================================================
 * ACTION: PREVIEW IMPORT
 * ============================================================ */

export async function previewImportJurnal(
    base64File: string
): Promise<ImportPreviewResult> {
    console.log("PREVIEW IMPORT JURNAL TERPANGGIL");

    try {
        const buffer = Buffer.from(base64File, "base64");
        const workbook = new ExcelJS.Workbook();

        await workbook.xlsx.load(buffer as any);

        console.log(
            "DAFTAR SHEET:",
            workbook.worksheets.map((sheet) => sheet.name)
        );

        const [akunRows]: any = await db.query(
            `SELECT a.no_akun, a.nama_akun, k.kelompok_biaya AS nama_kelompok
             FROM tb_akun a
             LEFT JOIN tb_kelompok_biaya k ON a.kelompok_biaya_id = k.id
             WHERE a.is_aktif = 1`
        );

        const [kelompokRows]: any = await db.query(
            "SELECT id, kelompok_biaya FROM tb_kelompok_biaya"
        );

        const [penerimaRows]: any = await db.query(
            "SELECT nama_penerima FROM tb_penerima"
        );

        const penerimaSet = new Set<string>(
            penerimaRows.map((p: any) =>
                String(p.nama_penerima).trim().toLowerCase()
            )
        );

        // Klasifikasi semua baris dari semua sheet berdasarkan prefix register.
        const barisPerJenis = collectRowsByRegisterPrefix(workbook);

        console.log("JUMLAH BARIS:", {
            CI: barisPerJenis.CI.length,
            CO: barisPerJenis.CO.length,
            KK: barisPerJenis.KK.length,
        });

        /* -------- PARSE CI (prefix BD_) -------- */

        const ciRows: ImportPreviewRow[] = [];

        for (const { sheet, headerMap, row, r, noRegistrasi } of barisPerJenis.CI) {
            const tanggal = toDateString(
                getCellValue(row, headerMap, "Tanggal")
            );

            const rekeningExcel = toText(
                getCellValue(row, headerMap, "Rekening")
            );

            const namaPengirim = toText(
                getCellValue(row, headerMap, "Nama Pengirim")
            );

            const perusahaan = toText(
                getCellValue(row, headerMap, "Perusahaan")
            );

            // Nama pemohon CI digabung dari perusahaan dan nama pengirim.
            const namaPemohon = [perusahaan, namaPengirim]
                .filter(Boolean)
                .join(" - ");

            const debit = toNumber(
                getCellValue(row, headerMap, "Debit", "Debet")
            );

            const detail = toText(
                getCellValue(row, headerMap, "Detail")
            );

            const noReferensi = toText(
                getCellValue(
                    row,
                    headerMap,
                    "No Referensi",
                    "No. Referensi",
                    "Nomor Referensi",
                    "No Reference",
                    "Reference"
                )
            );

            console.log(`CI ROW ${sheet.name}#${r}:`, {
                noRegistrasi,
                noReferensi,
            });

            const teksSumberLawan = toText(
                getCellValue(
                    row,
                    headerMap,
                    "Jenis Pekerjaan",
                    "Divisi",
                    "Kategori",
                    "Kategori Transaksi",
                    "Jenis Transaksi"
                )
            );

            const akunPiutangExcel = toText(
                getCellValue(
                    row,
                    headerMap,
                    "Jenis Piutang",
                    "Akun Lawan",
                    "Nama Akun Piutang",
                    "Akun Piutang",
                    "Nama Akun Lawan",
                    "Kode Akun Lawan"
                )
            );

            // Baca penanda akun dari kolom khusus maupun detail transaksi.
            // Bila terdeteksi pegawai/karyawan, wajib dicocokkan ke akun
            // Piutang Pegawai agar tidak jatuh ke Piutang Usaha.
            const indikasiPiutang = toText(
                getCellValue(
                    row,
                    headerMap,
                    "Keterangan",
                    "Uraian",
                    "Keterangan Transaksi"
                )
            );

            // Deteksi label eksplisit di sel lain meskipun nama header berubah.
            const nilaiSel = Array.isArray(row.values)
                ? row.values.slice(1)
                : Object.values(row.values);
            const labelPiutangDariSel = nilaiSel
                .map((value) => toText(value))
                .filter((value) =>
                    /piutang[\s\W]*(pegawai|karyawan|employee|staff)/i.test(
                        value
                    )
                )
                .join(" ");

            const sumberAkunPiutang = [
                teksSumberLawan,
                detail,
                indikasiPiutang,
                labelPiutangDariSel,
            ]
                .filter(Boolean)
                .join(" ");

            // Kalau Excel mengisi Kelompok Biaya + Jenis Biaya (format register
            // bank), akun lawan diambil dari situ, sama seperti CO. Piutang
            // (Usaha/Pegawai) hanya dipakai saat kedua kolom itu kosong.
            const kelompokBiayaCi = toText(
                getCellValue(row, headerMap, "Kelompok Biaya")
            );
            const jenisBiayaCi = toText(
                getCellValue(row, headerMap, "Jenis Biaya")
            );
            const pakaiKelompokBiaya = Boolean(
                kelompokBiayaCi.trim() || jenisBiayaCi.trim()
            );

            let akunPiutang: {
                noAkun: string | null;
                namaAkun: string | null;
                skor: number | null;
            };

            if (pakaiKelompokBiaya) {
                if (
                    norm(kelompokBiayaCi) === "rab" &&
                    norm(jenisBiayaCi) === "pelatihan"
                ) {
                    akunPiutang = {
                        noAkun: "99-0001",
                        namaAkun: "Pelatihan",
                        skor: 1,
                    };
                } else {
                    const akun = cariAkunBeban(
                        kelompokBiayaCi,
                        jenisBiayaCi,
                        kelompokRows,
                        akunRows
                    );
                    akunPiutang = {
                        noAkun: akun?.noAkun ?? null,
                        namaAkun: akun?.namaAkun ?? null,
                        skor: akun?.skor ?? null,
                    };
                }
            } else {
                akunPiutang = resolveAkunPiutang(
                    akunRows,
                    sumberAkunPiutang,
                    akunPiutangExcel
                );
            }

            console.log(`DETEKSI AKUN LAWAN CI ${sheet.name}#${r}:`, {
                teksSumberLawan,
                kelompokBiayaCi,
                jenisBiayaCi,
                akunPiutangExcel,
                sumberAkunPiutang,
                terpilih: akunPiutang,
            });

            const rekeningKey = rekeningExcel.toLowerCase();
            const noAkunKasBank = REKENING_MAPPING[rekeningKey] || null;

            const preview: ImportPreviewRow = {
                rowKey: `CI-${sheet.id}-${r}`,
                jenis: "CI",
                noRegistrasi: String(noRegistrasi).trim(),
                noReferensi,
                tanggal: tanggal || "",
                rekeningExcel,
                noAkunKasBank,
                skorMatchRekening: noAkunKasBank ? 1 : null,
                // CI memakai Nama Pemohon dari Excel; jangan isi penerima
                // dengan nama perusahaan secara otomatis.
                namaPihak: NAMA_PENERIMA_CI,
                isPihakBaru: false,
                teksSumberLawan,
                namaPemohon,
                noAkunLawan: akunPiutang.noAkun,
                namaAkunLawan: akunPiutang.namaAkun,
                skorMatchLawan: akunPiutang.skor,
                nominal: debit,
                // Pakai kolom Keterangan/Uraian dari Excel; kalau kosong,
                // jatuh ke Detail + Perusahaan seperti sebelumnya.
                keterangan:
                    indikasiPiutang ||
                    [detail, perusahaan].filter(Boolean).join(" - "),
                status: "siap",
            };

            if (!tanggal) {
                preview.status = "dilewati";
                preview.alasanDilewati = "Tanggal tidak valid";
            } else if (!noAkunKasBank) {
                preview.status = "dilewati";
                preview.alasanDilewati = `Rekening "${rekeningExcel}" belum dimapping ke akun Kas/Bank`;
            } else if (!akunPiutang.noAkun) {
                preview.status = "dilewati";
                preview.alasanDilewati = pakaiKelompokBiaya
                    ? `Tidak ditemukan akun "${jenisBiayaCi || "(kosong)"}" di kelompok "${kelompokBiayaCi || "(kosong)"}"`
                    : `Akun Piutang Pegawai tidak ditemukan di daftar akun aktif untuk baris ${noRegistrasi}`;
            } else if (debit <= 0) {
                preview.status = "dilewati";
                preview.alasanDilewati = "Nominal debit kosong / nol";
            }

            ciRows.push(preview);
        }

        /* -------- PARSE CO (prefix BK_) --------
         *
         * Format CO = tiap baris Excel adalah satu baris jurnal dengan
         * Debit ATAU Kredit. Satu nomor register = satu jurnal.
         *  - Debit = Kredit : dipakai apa adanya (tanpa baris bank).
         *  - Hanya Debit    : baris bank ditambah otomatis di sisi kredit,
         *                     akun dari kolom Rekening.
         *  - Hanya Kredit   : format register bank (uang keluar dari bank):
         *                     akun lawan di-Debit, bank di-Kredit.
         *  - Selain itu     : jurnal dilewati.
         * Kolom Rekening tidak wajib selama jurnal sudah seimbang.
         */

        const coRaw: CoRaw[] = [];

        for (const { sheet, headerMap, row, r, noRegistrasi } of barisPerJenis.CO) {
            coRaw.push({
                sheet,
                r,
                noRegistrasi: String(noRegistrasi).trim(),
                tanggal: toDateString(getCellValue(row, headerMap, "Tanggal")),
                rekeningExcel: toText(getCellValue(row, headerMap, "Rekening")),
                penerima: toText(getCellValue(row, headerMap, "Penerima")),
                pemohon: toText(getCellValue(row, headerMap, "User")),
                debit: toNumber(getCellValue(row, headerMap, "Debit", "Debet")),
                kredit: toNumber(getCellValue(row, headerMap, "Kredit")),
                keterangan: toText(getCellValue(row, headerMap, "Keterangan")),
                kelompokBiaya: toText(
                    getCellValue(row, headerMap, "Kelompok Biaya")
                ),
                jenisBiaya: toText(getCellValue(row, headerMap, "Jenis Biaya")),
            });
        }

        // Fill-down: kolom yang hanya diisi di baris pertama (Penerima,
        // Keterangan, dst.) dipakai untuk baris lain di nomor register yang sama.
        const grupCoRaw = new Map<string, CoRaw[]>();

        for (const raw of coRaw) {
            if (!grupCoRaw.has(raw.noRegistrasi)) {
                grupCoRaw.set(raw.noRegistrasi, []);
            }
            grupCoRaw.get(raw.noRegistrasi)!.push(raw);
        }

        for (const grup of grupCoRaw.values()) {
            const tanggalIsi = nilaiPertama(grup, (g) => g.tanggal);
            const rekeningIsi = nilaiPertama(grup, (g) => g.rekeningExcel);
            const penerimaIsi = nilaiPertama(grup, (g) => g.penerima);
            const pemohonIsi = nilaiPertama(grup, (g) => g.pemohon);
            const keteranganIsi = nilaiPertama(grup, (g) => g.keterangan);

            for (const g of grup) {
                if (!g.tanggal) g.tanggal = tanggalIsi || null;
                if (!g.rekeningExcel) g.rekeningExcel = rekeningIsi;
                if (!g.penerima) g.penerima = penerimaIsi;
                if (!g.pemohon) g.pemohon = pemohonIsi;
                if (!g.keterangan) g.keterangan = keteranganIsi;
            }
        }

        const coRows: BarisPreview[] = [];

        for (const raw of coRaw) {
            const {
                sheet,
                r,
                noRegistrasi,
                tanggal,
                rekeningExcel,
                penerima,
                pemohon,
                debit,
                kredit,
                keterangan,
                kelompokBiaya,
                jenisBiaya,
            } = raw;

            // Rekening hanya informasi (tidak wajib).
            const noAkunKasBank =
                REKENING_MAPPING[rekeningExcel.toLowerCase()] || null;

            // Akun dicari di dalam kelompok yang cocok PERSIS. Kalau kelompok
            // atau jenis biaya tidak sama dengan sistem -> akun kosong ->
            // baris dilewati.
            let noAkunLawan: string | null = null;
            let namaAkunLawan: string | null = null;
            let skorMatchLawan: number | null = null;

            try {
                if (
                    kelompokBiaya.trim().toLowerCase() === "rab" &&
                    jenisBiaya.trim().toLowerCase() === "pelatihan"
                ) {
                    noAkunLawan = "99-0001";
                    namaAkunLawan = "Pelatihan";
                    skorMatchLawan = 1;
                } else {
                    const akun = cariAkunBeban(
                        kelompokBiaya,
                        jenisBiaya,
                        kelompokRows,
                        akunRows
                    );

                    noAkunLawan = akun?.noAkun ?? null;
                    namaAkunLawan = akun?.namaAkun ?? null;
                    skorMatchLawan = akun?.skor ?? null;
                }
            } catch (matchErr) {
                console.error("Match error on CO row:", matchErr);
                noAkunLawan = null;
                namaAkunLawan = null;
                skorMatchLawan = null;
            }

            const preview: BarisPreview = {
                rowKey: `CO-${sheet.id}-${r}`,
                jenis: "CO",
                noRegistrasi,
                tanggal: tanggal || "",
                noReferensi: "",
                rekeningExcel,
                noAkunKasBank,
                namaPemohon: pemohon,
                skorMatchRekening: noAkunKasBank ? 1 : null,
                namaPihak: penerima,
                isPihakBaru: penerima
                    ? !penerimaSet.has(penerima.toLowerCase())
                    : false,
                teksSumberLawan: kelompokBiaya,
                noAkunLawan,
                namaAkunLawan,
                skorMatchLawan,
                nominal: debit > 0 ? debit : kredit,
                debit,
                kredit,
                keterangan,
                status: "siap",
            };

            if (!tanggal) {
                preview.status = "dilewati";
                preview.alasanDilewati = "Tanggal tidak valid";
            } else if (!noAkunLawan) {
                preview.status = "dilewati";
                preview.alasanDilewati = `Tidak ditemukan akun "${jenisBiaya || "(kosong)"}" di kelompok "${kelompokBiaya || "(kosong)"}"`;
            } else if (debit <= 0 && kredit <= 0) {
                preview.status = "dilewati";
                preview.alasanDilewati = "Debit dan kredit kosong / nol";
            } else if (debit > 0 && kredit > 0) {
                preview.status = "dilewati";
                preview.alasanDilewati =
                    "Debit dan kredit terisi bersamaan pada satu baris";
            }

            coRows.push(preview);
        }

        // Validasi per nomor register: satu jurnal utuh dan seimbang.
        // Kalau ada satu baris bermasalah / tidak seimbang, seluruh grup dilewati.
        const grupCoPreview = new Map<string, BarisPreview[]>();

        for (const p of coRows) {
            if (!grupCoPreview.has(p.noRegistrasi)) {
                grupCoPreview.set(p.noRegistrasi, []);
            }
            grupCoPreview.get(p.noRegistrasi)!.push(p);
        }

        for (const [no, grup] of grupCoPreview.entries()) {
            const bermasalah = grup.find((p) => p.status !== "siap");

            if (bermasalah) {
                for (const p of grup) {
                    if (p.status === "siap") {
                        p.status = "dilewati";
                        p.alasanDilewati = `Baris lain di nomor register ${no} bermasalah (${bermasalah.alasanDilewati}); seluruh jurnal dilewati`;
                    }
                }
                continue;
            }

            const evaluasi = evaluasiJurnalCo(grup, no);

            if (evaluasi.status === "tidak_valid") {
                for (const p of grup) {
                    p.status = "dilewati";
                    p.alasanDilewati = evaluasi.alasan;
                }
            } else if (evaluasi.status === "bank_otomatis") {
                // Tetap "siap"; beri tahu di preview bahwa baris bank akan ditambah.
                grup[0].peringatan = `Baris bank otomatis: Kredit ${evaluasi.noAkunKasBank} sebesar ${evaluasi.totalDebit}`;
            } else if (evaluasi.status === "register_bank") {
                // Info bank dipertahankan; arah jurnal dibalik saat commit.
                grup[0].peringatan = `Register bank: akun lawan di-Debit, Kredit ${evaluasi.noAkunKasBank} sebesar ${evaluasi.totalKredit}`;
            } else {
                // Jurnal sudah seimbang: tidak ada bank sama sekali.
                // Kosongkan info rekening agar preview tidak menampilkan bank -> akun.
                for (const p of grup) {
                    p.noAkunKasBank = null;
                    p.skorMatchRekening = null;
                    p.rekeningExcel = "";
                }
            }
        }

        /* -------- PARSE PETTY CASH (prefix KK_) -------- */

        const kkRows: ImportPreviewRow[] = [];

        for (const { sheet, headerMap, row, r, noRegistrasi } of barisPerJenis.KK) {
            const tanggal = toDateString(
                getCellValue(row, headerMap, "Tanggal")
            );

            const kelompokBiaya = toText(
                getCellValue(row, headerMap, "Kelompok Biaya")
            );

            const jenisBiaya = toText(
                getCellValue(row, headerMap, "Jenis Biaya")
            );

            const keterangan = toText(
                getCellValue(row, headerMap, "Keterangan")
            );

            const kredit = toNumber(
                getCellValue(row, headerMap, "Kredit")
            );

            // Penerima & Pemohon petty cash.
            // Tambahkan alias header lain di sini bila nama kolom di Excel berbeda.
            const penerima = toText(
                getCellValue(
                    row,
                    headerMap,
                    "Penerima",
                    "Nama Penerima",
                    "Diterima Oleh"
                )
            );

            const pemohon = toText(
                getCellValue(
                    row,
                    headerMap,
                    "Pemohon",
                    "Nama Pemohon",
                    "User"
                )
            );

            // Petty cash: akun dicari di dalam kelompok yang cocok persis.
            const akun = cariAkunBeban(
                kelompokBiaya,
                jenisBiaya,
                kelompokRows,
                akunRows
            );

            let noAkunLawan: string | null = akun?.noAkun ?? null;
            let namaAkunLawan: string | null = akun?.namaAkun ?? null;
            let skorMatchLawan: number | null = akun?.skor ?? null;

            // Pengecualian RAB / Pelatihan tetap dipertahankan.
            if (
                kelompokBiaya.trim().toLowerCase() === "rab" &&
                jenisBiaya.trim().toLowerCase() === "pelatihan"
            ) {
                noAkunLawan = "99-0001";
                namaAkunLawan = "Pelatihan";
                skorMatchLawan = 1;
            }

            const preview: ImportPreviewRow = {
                rowKey: `KK-${sheet.id}-${r}`,
                jenis: "KK",
                noRegistrasi: String(noRegistrasi).trim(),
                tanggal: tanggal || "",
                noReferensi: "",
                rekeningExcel: "Kas Kecil",
                noAkunKasBank: AKUN_KAS_KECIL,
                skorMatchRekening: 1,
                namaPihak: penerima,
                isPihakBaru: penerima
                    ? !penerimaSet.has(penerima.toLowerCase())
                    : false,
                namaPemohon: pemohon,
                teksSumberLawan: kelompokBiaya,
                noAkunLawan,
                namaAkunLawan,
                skorMatchLawan,
                nominal: kredit,
                keterangan,
                status: "siap",
            };

            if (!tanggal) {
                preview.status = "dilewati";
                preview.alasanDilewati = "Tanggal tidak valid";
            } else if (!noAkunLawan) {
                preview.status = "dilewati";
                preview.alasanDilewati = `Akun "${jenisBiaya || "(kosong)"}" tidak ditemukan di kelompok "${kelompokBiaya || "(kosong)"}"`;
            } else if (kredit <= 0) {
                preview.status = "dilewati";
                preview.alasanDilewati = "Nominal kredit kosong / nol";
            }

            kkRows.push(preview);
        }

        const semuaRows = [...ciRows, ...coRows, ...kkRows];

        // Tandai baris yang no register-nya sudah ada di jurnal.
        const sudahAda = await ambilNoRegistrasiSudahAda(
            semuaRows.map((row) => row.noRegistrasi)
        );

        for (const row of semuaRows) {
            if (sudahAda.has(normNo(row.noRegistrasi))) {
                row.isDuplikat = true;
                row.peringatan = `No register ${row.noRegistrasi} sudah ada di jurnal dan tidak akan diimpor ulang`;
            }
        }

        const totalBaris = semuaRows.length;
        const duplikat = semuaRows.filter((row) => row.isDuplikat).length;
        const siap = semuaRows.filter(
            (row) => row.status === "siap" && !row.isDuplikat
        ).length;

        console.log("TOTAL CI:", ciRows.length);
        console.log("TOTAL CO:", coRows.length);
        console.log("TOTAL KK:", kkRows.length);

        return {
            success: true,
            ci: ciRows,
            co: coRows,
            kk: kkRows,
            rekeningBelumDimapping: [],
            summary: {
                totalBaris,
                siap,
                duplikat,
                dilewati: totalBaris - siap - duplikat,
            },
        };
    } catch (error: any) {
        console.error("previewImportJurnal error:", error);

        return {
            success: false,
            message: error?.message || "Gagal membaca file Excel.",
            ci: [],
            co: [],
            kk: [],
            rekeningBelumDimapping: [],
            summary: {
                totalBaris: 0,
                siap: 0,
                dilewati: 0,
            },
        };
    }
}

/* ============================================================
 * ACTION: COMMIT IMPORT
 * GROUPING BERDASARKAN JENIS DAN NOMOR REGISTER
 * ============================================================ */

async function resolvePihakId(namaPihak: string): Promise<number | null> {
    const nama = (namaPihak || "").trim();

    if (!nama) return null;

    const [rows]: any = await db.query(
        `SELECT id
         FROM tb_penerima
         WHERE LOWER(nama_penerima) = LOWER(?)
         LIMIT 1`,
        [nama]
    );

    if (rows.length > 0) {
        return Number(rows[0].id);
    }

    const [insertResult]: any = await db.query(
        "INSERT INTO tb_penerima (nama_penerima) VALUES (?)",
        [nama]
    );

    return Number(insertResult.insertId);
}

async function resolvePemohonId(namaPemohon: string): Promise<number | null> {
    const nama = (namaPemohon || "").trim();

    if (!nama) return null;

    const [rows]: any = await db.query(
        `SELECT id
         FROM tb_pemohon
         WHERE LOWER(nama_pemohon) = LOWER(?)
         LIMIT 1`,
        [nama]
    );

    if (rows.length > 0) {
        return Number(rows[0].id);
    }

    const [insertResult]: any = await db.query(
        "INSERT INTO tb_pemohon (nama_pemohon) VALUES (?)",
        [nama]
    );

    return Number(insertResult.insertId);
}

export async function commitImportJurnal(rows: ImportPreviewRow[]) {
    const hasil = {
        berhasil: 0,
        gagal: 0,
        duplikat: 0,
        pesanGagal: [] as string[],
    };

    const groupedMap = new Map<string, BarisPreview[]>();

    // Cek ulang ke database di server (jangan hanya percaya flag dari klien).
    const sudahAda = await ambilNoRegistrasiSudahAda(
        rows.map((row) => row.noRegistrasi)
    );
    const kunciDuplikat = new Set<string>();

    for (const row of rows) {
        if (sudahAda.has(normNo(row.noRegistrasi))) {
            kunciDuplikat.add(`${row.jenis}:${row.noRegistrasi}`);
            continue;
        }

        // CI dan KK: baris yang tidak siap dihitung gagal per baris (perilaku lama).
        // CO: validasi dilakukan per grup (jurnal utuh) di bawah.
        if (
            row.jenis !== "CO" &&
            (row.status !== "siap" || !row.noAkunKasBank || !row.noAkunLawan)
        ) {
            hasil.gagal++;

            hasil.pesanGagal.push(
                `${row.noRegistrasi || "Baris"}: baris tidak siap untuk diimpor`
            );

            continue;
        }

        const groupKey = `${row.jenis}:${row.noRegistrasi}`;

        if (!groupedMap.has(groupKey)) {
            groupedMap.set(groupKey, []);
        }

        groupedMap.get(groupKey)!.push(row as BarisPreview);
    }

    // Dihitung per jurnal (per no register), bukan per baris Excel.
    hasil.duplikat += kunciDuplikat.size;

    for (const [, groupRows] of groupedMap.entries()) {
        const firstRow = groupRows[0];

        try {
            const noReferensi = (firstRow.noReferensi || "").trim();

            console.log("COMMIT IMPORT:", {
                jenis: firstRow.jenis,
                noRegistrasi: firstRow.noRegistrasi,
                noReferensi,
            });

            if (
                firstRow.jenis === "CI" &&
                groupRows.some(
                    (row) => (row.noReferensi || "").trim() !== noReferensi
                )
            ) {
                hasil.gagal++;

                hasil.pesanGagal.push(
                    `${firstRow.noRegistrasi}: nomor referensi berbeda dalam satu grup jurnal CI.`
                );

                continue;
            }

            // CO: satu jurnal utuh. Semua baris harus siap, lalu jurnal dievaluasi:
            // seimbang -> apa adanya; hanya debit -> bank otomatis;
            // hanya kredit -> register bank; selain itu gagal.
            let evaluasiCo: EvaluasiJurnalCo | null = null;

            if (firstRow.jenis === "CO") {
                const bermasalah = groupRows.find(
                    (row) => row.status !== "siap" || !row.noAkunLawan
                );

                if (bermasalah) {
                    hasil.gagal++;

                    hasil.pesanGagal.push(
                        `${firstRow.noRegistrasi}: ada baris yang tidak siap (${bermasalah.alasanDilewati || "akun lawan kosong"}); seluruh jurnal tidak diimpor.`
                    );

                    continue;
                }

                evaluasiCo = evaluasiJurnalCo(groupRows, firstRow.noRegistrasi);

                if (evaluasiCo.status === "tidak_valid") {
                    hasil.gagal++;

                    hasil.pesanGagal.push(
                        `${firstRow.noRegistrasi}: ${evaluasiCo.alasan}.`
                    );

                    continue;
                }
            }

            // Untuk CO dan KK, ambil nilai pertama yang terisi dalam grup
            // (Penerima / Pemohon / Keterangan biasanya hanya ada di baris pertama).
            const ambilPertama = (f: (r: ImportPreviewRow) => string | undefined | null) =>
                groupRows.map(f).find((v) => (v ?? "").trim() !== "") ?? "";

            const ambilDariGrup =
                firstRow.jenis === "CO" || firstRow.jenis === "KK";

            const namaPihak = ambilDariGrup
                ? ambilPertama((r) => r.namaPihak)
                : firstRow.namaPihak;

            const namaPemohon = ambilDariGrup
                ? ambilPertama((r) => r.namaPemohon)
                : firstRow.namaPemohon;

            const keteranganJurnal =
                firstRow.jenis === "CO"
                    ? ambilPertama((r) => r.keterangan)
                    : firstRow.keterangan;

            const penerimaId = await resolvePihakId(namaPihak);

            // resolvePemohonId mengembalikan null bila nama kosong,
            // jadi aman dipakai untuk semua jenis (CI, CO, KK).
            const pemohonId = await resolvePemohonId(namaPemohon);

            const items: any[] = [];
            let totalNominal = 0;

            if (firstRow.jenis === "CI") {
                // Pemasukan: kas/bank debit, piutang kredit.
                for (const row of groupRows) {
                    items.push({
                        accountCode: row.noAkunLawan,
                        debit: 0,
                        kredit: row.nominal,
                        keterangan: row.keterangan,
                    });

                    totalNominal += row.nominal;
                }

                items.unshift({
                    accountCode: firstRow.noAkunKasBank,
                    debit: totalNominal,
                    kredit: 0,
                    keterangan:
                        firstRow.keterangan || "Import Pemasukan (CI)",
                });
            } else if (firstRow.jenis === "CO") {
                // Register bank: Kredit di Excel = uang keluar dari bank,
                // jadi di jurnal menjadi Debit pada akun lawan.
                const registerBank =
                    !!evaluasiCo && evaluasiCo.status === "register_bank";

                // Pengeluaran: baris jurnal dari Excel (arah dibalik
                // bila format register bank).
                for (const row of groupRows) {
                    items.push({
                        accountCode: row.noAkunLawan,
                        debit: registerBank
                            ? row.kredit ?? 0
                            : row.debit ?? 0,
                        kredit: registerBank ? 0 : row.kredit ?? 0,
                        keterangan:
                            row.keterangan ||
                            keteranganJurnal ||
                            "Import Pengeluaran (CO)",
                    });
                }

                // Hanya ada sisi debit: tambah baris bank otomatis di sisi kredit
                // (akun dari kolom Rekening).
                if (evaluasiCo && evaluasiCo.status === "bank_otomatis") {
                    items.push({
                        accountCode: evaluasiCo.noAkunKasBank,
                        debit: 0,
                        kredit: evaluasiCo.totalDebit,
                        keterangan:
                            keteranganJurnal || "Import Pengeluaran (CO)",
                    });
                }

                // Register bank: baris bank di sisi kredit
                // (akun dari kolom Rekening).
                if (evaluasiCo && evaluasiCo.status === "register_bank") {
                    items.push({
                        accountCode: evaluasiCo.noAkunKasBank,
                        debit: 0,
                        kredit: evaluasiCo.totalKredit,
                        keterangan:
                            keteranganJurnal || "Import Pengeluaran (CO)",
                    });
                }
            } else {
                // Petty cash: akun lawan debit, kas kecil kredit.
                for (const row of groupRows) {
                    items.push({
                        accountCode: row.noAkunLawan,
                        debit: row.nominal,
                        kredit: 0,
                        keterangan: row.keterangan,
                    });

                    totalNominal += row.nominal;
                }

                items.push({
                    accountCode: firstRow.noAkunKasBank,
                    debit: 0,
                    kredit: totalNominal,
                    keterangan:
                        firstRow.keterangan || "Import Petty Cash (KK)",
                });
            }

            const payload = {
                tanggal: firstRow.tanggal,
                noRegistrasi: firstRow.noRegistrasi,
                noReferensi,
                penerimaId,
                pemohonId,
                keterangan:
                    keteranganJurnal ||
                    (firstRow.jenis === "CI"
                        ? "Import Pemasukan (CI)"
                        : firstRow.jenis === "CO"
                            ? "Import Pengeluaran (CO)"
                            : "Import Petty Cash (KK)"),
                items,
                // Supaya activity log mencatat aksi IMPORT, bukan CREATE.
                logAksi: "IMPORT" as const,
            };

            const result =
                firstRow.jenis === "CI" && noReferensi
                    ? await createJurnalDenganReferensiInvoiceOnly(payload)
                    : await createJurnalUmum(payload);

            if (result.success) {
                hasil.berhasil++;
            } else if (result.message?.includes("sudah ada di jurnal")) {
                hasil.duplikat++;
            } else {
                hasil.gagal++;

                hasil.pesanGagal.push(
                    `${firstRow.noRegistrasi}: ${result.message}`
                );
            }
        } catch (error: unknown) {
            hasil.gagal++;

            const pesan =
                error instanceof Error
                    ? error.message
                    : "Terjadi kesalahan yang tidak diketahui.";

            hasil.pesanGagal.push(`${firstRow.noRegistrasi}: ${pesan}`);
        }
    }

    // Log ringkasan satu kali import (di luar transaksi jurnal, pakai pool).
    await catatActivityLog(db, {
        aksi: "IMPORT",
        modul: "jurnal-import",
        dataSesudah: {
            berhasil: hasil.berhasil,
            duplikat: hasil.duplikat,
            gagal: hasil.gagal,
            pesanGagal: hasil.pesanGagal.slice(0, 50),
        },
        keterangan: `Import selesai. Berhasil ${hasil.berhasil}, duplikat ${hasil.duplikat}, gagal ${hasil.gagal}`,
        ...(await getLogUser()),
    });

    revalidatePath("/dashboard/finance/pos/jurnal");
    revalidatePath("/dashboard/finance/riwayat");
    revalidatePath("/dashboard/finance/invoices");

    return {
        success: hasil.gagal === 0,
        message:
            `Import selesai. Berhasil: ${hasil.berhasil}, ` +
            `Duplikat: ${hasil.duplikat}, Gagal: ${hasil.gagal}.`,
        ...hasil,
    };
}