// lib/activityLog.ts
// JANGAN beri "use server" di file ini, supaya fungsinya tidak
// bisa dipanggil langsung dari browser.

export interface ActivityLogInput {
    aksi: "CREATE" | "DELETE" | "IMPORT";
    modul?: string;
    recordId?: number | null;
    noRegistrasi?: string | null;
    dataSebelum?: unknown;
    dataSesudah?: unknown;
    keterangan?: string | null;
    userId?: number | string | null;
    userName?: string | null;
}

const toJson = (v: unknown) => (v == null ? null : JSON.stringify(v));

// user_id di DB bertipe INT: selain angka bulat positif disimpan NULL
const toUserId = (v: unknown): number | null => {
    const n = Number(v);
    return Number.isInteger(n) && n > 0 ? n : null;
};

const potong = (v: string | null | undefined, max: number) =>
    v == null ? null : String(v).slice(0, max);

// Pakai connection yang sama dengan transaksi, jadi kalau jurnal
// di-rollback, lognya ikut batal. Untuk log di luar transaksi,
// kirim pool `db` sebagai connection.
export async function catatActivityLog(connection: any, e: ActivityLogInput) {
    try {
        await connection.query(
            `INSERT INTO tb_activity_log
               (created_at, user_id, user_name, aksi, modul, record_id,
                no_registrasi, data_sebelum, data_sesudah, keterangan)
             VALUES (NOW(), ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                toUserId(e.userId),
                potong(e.userName, 100),
                e.aksi,
                e.modul ?? "jurnal",
                e.recordId ?? null,
                potong(e.noRegistrasi, 50),
                toJson(e.dataSebelum),
                toJson(e.dataSesudah),
                potong(e.keterangan, 255),
            ]
        );
    } catch (err) {
        // Gagal mencatat log tidak boleh menggagalkan jurnal.
        console.error("CATAT_ACTIVITY_LOG_ERROR:", err);
    }
}

// Ambil user dari sesi di server. Jangan terima userId dari klien.
export async function getLogUser(): Promise<{
    userId: number | null;
    userName: string | null;
}> {
    try {
        // TODO: SESUAIKAN dengan auth kamu, contoh next-auth:
        // const session = await auth();
        // return {
        //     userId: toUserId(session?.user?.id),
        //     userName: session?.user?.name ?? null,
        // };
        return { userId: null, userName: null };
    } catch {
        return { userId: null, userName: null };
    }
}