const fs = require('fs');
const path = require('path');
const pdfjsLib = require('pdfjs-dist/legacy/build/pdf.mjs');

/**
 * Extracts text from each page of a PDF file using pdfjs-dist.
 * @param {string} pdfPath - Path to the PDF file
 * @returns {Promise<string[]>} Array of page texts
 */
async function extractWithPdfjs(pdfPath) {
  const data = new Uint8Array(fs.readFileSync(pdfPath));
  const standardFontDataUrl = path.join(
    __dirname,
    'node_modules',
    'pdfjs-dist',
    'standard_fonts'
  );
  const loadingTask = pdfjsLib.getDocument({
    data,
    standardFontDataUrl: standardFontDataUrl + '/'
  });
  const pdfDoc = await loadingTask.promise;
  const pagesArray = [];

  for (let i = 1; i <= pdfDoc.numPages; i++) {
    const page = await pdfDoc.getPage(i);
    const content = await page.getTextContent();
    const pageText = content.items.map(item => item.str).join(' ');
    pagesArray.push(pageText);
  }
  return pagesArray;
}

module.exports = { extractWithPdfjs };
