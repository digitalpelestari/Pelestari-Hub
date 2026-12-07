"use client"

import { createRoot } from "react-dom/client"
import { flushSync } from "react-dom"
import Swal from "sweetalert2"
import { InvoicePrint } from "@/components/invoice-print"

// =========================================================================
// CETAK INVOICE DI IFRAME TERPISAH
// Invoice dirender di dokumen kosong (tanpa sidebar, tabel, dan popup),
// supaya tata letak halaman aplikasi tidak membuat hasil cetak kosong.
// =========================================================================

function tungguStylesheet(link: HTMLLinkElement) {
  return new Promise<void>((resolve) => {
    if (link.sheet) return resolve()
    link.addEventListener("load", () => resolve(), { once: true })
    link.addEventListener("error", () => resolve(), { once: true })
  })
}

function tungguGambar(img: HTMLImageElement) {
  return new Promise<void>((resolve) => {
    if (img.complete) return resolve()
    img.addEventListener("load", () => resolve(), { once: true })
    img.addEventListener("error", () => resolve(), { once: true })
  })
}

async function cetakDiIframe(data: any) {
  const iframe = document.createElement("iframe")
  iframe.setAttribute("aria-hidden", "true")
  iframe.style.cssText =
    "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden"
  document.body.appendChild(iframe)

  const win = iframe.contentWindow
  const doc = iframe.contentDocument
  if (!win || !doc) {
    iframe.remove()
    throw new Error("Browser tidak mendukung pencetakan.")
  }

  doc.open()
  doc.write("<!DOCTYPE html><html><head></head><body></body></html>")
  doc.close()

  // Bawa class <html> (variabel font next/font) dan semua CSS aplikasi.
  doc.documentElement.className = document.documentElement.className
  const links: HTMLLinkElement[] = []
  document
    .querySelectorAll('link[rel="stylesheet"], style')
    .forEach((node) => {
      const clone = node.cloneNode(true) as HTMLElement
      doc.head.appendChild(clone)
      if (clone.tagName === "LINK") links.push(clone as HTMLLinkElement)
    })
  const title = doc.createElement("title")
  title.textContent = data?.nomor_invoice
    ? `Invoice ${data.nomor_invoice}`
    : "Invoice"
  doc.head.appendChild(title)

  const container = doc.createElement("div")
  doc.body.appendChild(container)
  const root = createRoot(container)
  flushSync(() => {
    root.render(<InvoicePrint data={data} />)
  })

  await Promise.all([
    ...links.map(tungguStylesheet),
    ...Array.from(doc.images).map(tungguGambar),
  ])

  const bersihkan = () => {
    root.unmount()
    iframe.remove()
  }
  win.addEventListener("afterprint", () => setTimeout(bersihkan, 0), {
    once: true,
  })

  win.focus()
  win.print()
}

// Format tanggal ke dd/mm/yyyy seperti di daftar invoice.
function formatTanggalCetak(value: unknown) {
  if (!value) return "-"
  const date = new Date(value as string)
  if (Number.isNaN(date.getTime())) return String(value)
  return date.toLocaleDateString("id-ID")
}

// =========================================================================
// ALUR CETAK: PILIH METODE PEMBAYARAN -> CETAK
// =========================================================================
export async function cetakInvoice(invoice: any) {
  const data = {
    ...invoice,
    // Daftar invoice sudah mengirim tanggal yang terformat; detail belum.
    tanggal:
      typeof invoice.tanggal === "string" && invoice.tanggal.includes("/")
        ? invoice.tanggal
        : formatTanggalCetak(invoice.tanggal),
    tanggal_jatuh_tempo:
      invoice.tanggal_jatuh_tempo ??
      formatTanggalCetak(invoice.tanggal_jatuhtempo),
  }

  const pilihan = await Swal.fire({
    title: "Pilih Metode Pembayaran",
    text: "Metode pembayaran yang ditampilkan pada invoice",
    icon: "question",
    showDenyButton: true,
    showCancelButton: true,
    confirmButtonText: "Rekening Bank",
    denyButtonText: "Rekening VA",
    cancelButtonText: "Batal",
    confirmButtonColor: "#18181b",
    denyButtonColor: "#0170c0",
  })

  if (pilihan.isConfirmed) {
    await cetakDiIframe({ ...data, metode_pembayaran: "biasa" })
    return
  }

  if (pilihan.isDenied) {
    const { value: noVA } = await Swal.fire({
      title: "Masukkan Nomor Virtual Account",
      input: "text",
      inputPlaceholder: "Contoh: 88081234567890",
      showCancelButton: true,
      confirmButtonText: "Cetak Invoice",
      cancelButtonText: "Batal",
      confirmButtonColor: "#0170c0",
      inputValidator: (value) => {
        if (!value) return "Nomor VA wajib diisi"
      },
    })

    if (noVA) {
      await cetakDiIframe({
        ...data,
        metode_pembayaran: "va",
        va_nomor: noVA,
        va_bank: "BCA",
      })
    }
  }
}
