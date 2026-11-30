import { read } from "javascript-excel/read";

declare const file: Blob; // a File from <input type="file">, a Uint8Array or an ArrayBuffer

const { workbook, warnings } = await read(file);
for (const sheet of workbook.sheets) {
  console.log(sheet.name, sheet.dimension, sheet.rows[0]?.map((cell) => cell?.value));
}

// Opt in to the text stored for number and ISO-date cells, e.g. to keep "50.30" as written.
const exact = await read(file, { rawText: true });
const cell = exact.workbook.sheets[0]?.rows[0]?.[0];
console.log(cell?.type, cell?.value, cell?.rawText); // "number" 50.3 "50.30"
