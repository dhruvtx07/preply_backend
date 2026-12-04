const pdfParse = require('pdf-parse');
const { badRequest } = require('./error');

/**
 * Extracts plain text from an uploaded PDF buffer (pdf-parse v2 streaming API).
 * Parse failures are client errors — a corrupt/encrypted upload must not
 * surface as a 500.
 */
const extractPdfText = async (buffer) => {
  const parser = new pdfParse.PDFParse(Uint8Array.from(buffer));
  try {
    const result = await parser.getText();
    return result.text;
  } catch (error) {
    throw badRequest('The uploaded resume could not be read as a PDF.', { field: 'resume' });
  } finally {
    // Release the parser's worker/resources; tolerate older builds without it.
    if (typeof parser.destroy === 'function') await parser.destroy();
  }
};

module.exports = { extractPdfText };
