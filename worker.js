const { parentPort, workerData } = require('worker_threads');
const { extractWithPdfjs } = require('./pdfTools');

/**
 * Tokenizes a string for FTS5 indexing.
 * Removes punctuation, lowercases, splits on whitespace.
 * @param {string} text
 * @returns {string} tokenized text
 */
function tokenize(text) {
  return text.replace(/[^\w\s]/g, ' ')
             .toLowerCase()
             .split(/\s+/)
             .filter(Boolean)
             .join(' ');
}

/**
 * Worker thread implementation that can either extract PDF text or tokenize content
 * based on workerData.type
 */
if (workerData.type === 'extractor') {
  // PDF Extractor worker
  parentPort.on('message', async (job) => {
    try {
      const { filePath } = job;
      console.log('extracting for path', filePath);
      const pages = await extractWithPdfjs(filePath);
      parentPort.postMessage({ 
        type: 'success', 
        filePath,
        pages
      });
    } catch (error) {
      parentPort.postMessage({ 
        type: 'error',
        filePath: job.filePath,
        error: error.message 
      });
    }
  });
} else if (workerData.type === 'tokenizer') {
  // Tokenizer worker
  parentPort.on('message', (job) => {
    try {
      const { filePath, pages } = job;
      console.log('tokenizing for path', filePath);
      const tokenizedPages = pages.map(pageText => tokenize(pageText));
      parentPort.postMessage({
        type: 'success',
        filePath,
        tokenizedPages
      });
    } catch (error) {
      parentPort.postMessage({
        type: 'error',
        filePath: job.filePath,
        error: error.message
      });
    }
  });
}
