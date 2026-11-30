import { PDFDocument } from 'pdf-lib';

/**
 * Pure-JS physical PDF splitter powered by pdf-lib (works on Windows/Linux/Docker/Android WebView).
 * Loads the source PDF once and extracts arbitrary 1-based page ranges into valid standalone PDFs.
 */
export class PdfPhysicalSplitter {
  private readonly sourceDoc: PDFDocument;
  public readonly totalPages: number;

  private constructor(sourceDoc: PDFDocument) {
    this.sourceDoc = sourceDoc;
    this.totalPages = sourceDoc.getPageCount();
  }

  public static async fromBytes(bytes: Uint8Array): Promise<PdfPhysicalSplitter> {
    const doc = await PDFDocument.load(bytes, { ignoreEncryption: true });
    return new PdfPhysicalSplitter(doc);
  }

  /**
   * Extracts 1-based inclusive range [pageStart, pageEnd] into a standalone PDF binary.
   */
  public async extractRange(pageStart: number, pageEnd: number): Promise<Uint8Array> {
    const startIdx = Math.max(0, Math.min(this.totalPages - 1, Math.round(pageStart) - 1));
    const endIdx = Math.max(startIdx, Math.min(this.totalPages - 1, Math.round(pageEnd) - 1));
    const indices: number[] = [];
    for (let i = startIdx; i <= endIdx; i++) {
      indices.push(i);
    }

    const outDoc = await PDFDocument.create();
    const copied = await outDoc.copyPages(this.sourceDoc, indices);
    for (const page of copied) {
      outDoc.addPage(page);
    }
    return await outDoc.save();
  }
}

export function buildSplitPdfFileName(bookTitle: string, index: number, sectionTitle: string, pageStart: number, pageEnd: number): string {
  const clean = (s: string, maxLen: number) =>
    s
      .replace(/[\\/:*?"<>|\s]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, maxLen) || 'part';
  const prefix = clean(bookTitle, 24);
  const sec = clean(sectionTitle, 28);
  return `${prefix}_${String(index + 1).padStart(2, '0')}_${sec}_p${pageStart}-${pageEnd}.pdf`;
}
