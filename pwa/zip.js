/**
 * EchoPage - Lightweight slice-based ZIP reader for large audiobooks on iOS Safari.
 * Supports ZIP_STORED (0) with zero-copy Blob.slice() and ZIP_DEFLATED (8) via DecompressionStream.
 */
window.EchoPageZip = (() => {
  const EOCD_SIG = 0x06054b50;
  const CD_SIG = 0x02014b50;
  const LFH_SIG = 0x04034b50;

  async function readSliceBuffer(file, start, end) {
    const slice = file.slice(start, end);
    return await slice.arrayBuffer();
  }

  function decodeString(bytes) {
    return new TextDecoder("utf-8").decode(bytes);
  }

  async function inflateRawBlob(blob) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error("DecompressionStream non supportato su questo browser.");
    }
    const ds = new DecompressionStream("deflate-raw");
    const stream = blob.stream().pipeThrough(ds);
    return await new Response(stream).blob();
  }

  async function readEntries(file) {
    const tailLen = Math.min(file.size, 65557);
    const tailStart = file.size - tailLen;
    const tailBuf = await readSliceBuffer(file, tailStart, file.size);
    const tailView = new DataView(tailBuf);

    let eocdOffset = -1;
    for (let i = tailBuf.byteLength - 22; i >= 0; i--) {
      if (tailView.getUint32(i, true) === EOCD_SIG) {
        eocdOffset = i;
        break;
      }
    }
    if (eocdOffset === -1) {
      throw new Error("File .zip non valido (EOCD non trovato).");
    }

    const cdCount = tailView.getUint16(eocdOffset + 10, true);
    const cdSize = tailView.getUint32(eocdOffset + 12, true);
    const cdOffset = tailView.getUint32(eocdOffset + 16, true);

    const cdBuf = await readSliceBuffer(file, cdOffset, cdOffset + cdSize);
    const cdView = new DataView(cdBuf);
    const cdBytes = new Uint8Array(cdBuf);

    const entries = [];
    let ptr = 0;

    for (let i = 0; i < cdCount && ptr + 46 <= cdBuf.byteLength; i++) {
      if (cdView.getUint32(ptr, true) !== CD_SIG) {
        throw new Error("Central Directory ZIP corrotto.");
      }
      const method = cdView.getUint16(ptr + 10, true);
      const compressedSize = cdView.getUint32(ptr + 20, true);
      const uncompressedSize = cdView.getUint32(ptr + 24, true);
      const nameLen = cdView.getUint16(ptr + 28, true);
      const extraLen = cdView.getUint16(ptr + 30, true);
      const commentLen = cdView.getUint16(ptr + 32, true);
      const localHeaderOffset = cdView.getUint32(ptr + 42, true);

      const name = decodeString(cdBytes.subarray(ptr + 46, ptr + 46 + nameLen));
      ptr += 46 + nameLen + extraLen + commentLen;

      const baseName = name.split("/").pop();
      if (name.endsWith("/") || name.startsWith("__MACOSX/") || baseName.startsWith("._")) continue;

      entries.push({
        name,
        method,
        compressedSize,
        uncompressedSize,
        async getBlob(mimeType = "application/octet-stream") {
          const lfhBuf = await readSliceBuffer(file, localHeaderOffset, localHeaderOffset + 30);
          const lfhView = new DataView(lfhBuf);
          if (lfhView.getUint32(0, true) !== LFH_SIG) {
            throw new Error(`Header locale non valido per ${name}`);
          }
          const lfhNameLen = lfhView.getUint16(26, true);
          const lfhExtraLen = lfhView.getUint16(28, true);
          const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
          const rawBlob = file.slice(dataStart, dataStart + compressedSize, mimeType);

          if (method === 0) {
            return rawBlob;
          } else if (method === 8) {
            const inflated = await inflateRawBlob(rawBlob);
            return new Blob([inflated], { type: mimeType });
          } else {
            throw new Error(`Metodo di compressione ZIP (${method}) non supportato per ${name}`);
          }
        },
        async getText() {
          const blob = await this.getBlob("text/plain");
          return await blob.text();
        }
      });
    }

    return entries;
  }

  return { readEntries };
})();
