import { createHash } from 'node:crypto';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';

export interface GenerateAdmitCardPdfInput {
  admitCardNumber: string;
  examTitle: string;
  examId: string;
  applicationId: string;
  referenceNumber: string | null;
  candidateName: string;
  dateOfBirth: string | null;
  category: string | null;
  disabilityStatus: boolean;
  requiresScribe: boolean;
  centreCode: string;
  centreName: string;
  districtName: string | null;
  fullAddress: string;
  examDate: string | null;
  shift: string | null;
  qrCodePayload: string;
  photographBuffer: Buffer | null;
}

export async function generateAdmitCardPdf(
  input: GenerateAdmitCardPdfInput,
): Promise<{ pdfBuffer: Buffer; checksumSha256: string }> {
  const qrBuffer = await QRCode.toBuffer(input.qrCodePayload, {
    type: 'png',
    width: 140,
    margin: 1,
    errorCorrectionLevel: 'M',
  });

  const pdfBuffer = await new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margin: 40,
      compress: false,
      info: {
        Title: `Admit Card - ${input.admitCardNumber}`,
        Author: 'ParikshaHub',
        Subject: input.examTitle,
      },
    });

    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer | Uint8Array) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    // Top Header Banner
    doc
      .font('Helvetica-Bold')
      .fontSize(18)
      .fillColor('#0f172a')
      .text('ParikshaHub — Official Examination Admit Card', { align: 'left' });
    doc
      .font('Helvetica')
      .fontSize(11)
      .fillColor('#334155')
      .text(input.examTitle);
    doc.moveDown(0.5);
    doc
      .moveTo(40, doc.y)
      .lineTo(555, doc.y)
      .strokeColor('#cbd5e1')
      .stroke();
    doc.moveDown(0.8);

    const topSectionY = doc.y;

    // Candidate Photo Frame on right
    const photoX = 430;
    const photoY = topSectionY;
    doc.rect(photoX, photoY, 115, 130).strokeColor('#94a3b8').stroke();
    let photoEmbedded = false;
    if (input.photographBuffer && input.photographBuffer.length > 0) {
      try {
        doc.image(input.photographBuffer, photoX + 4, photoY + 4, {
          fit: [107, 110],
          align: 'center',
          valign: 'center',
        });
        photoEmbedded = true;
      } catch {
        photoEmbedded = false;
      }
    }
    doc
      .font('Helvetica')
      .fontSize(8)
      .fillColor('#475569')
      .text(
        photoEmbedded ? 'Candidate Photograph' : 'Photo on Record',
        photoX + 4,
        photoY + 116,
        { width: 107, align: 'center' },
      );

    // Left Column Candidate & Application Details
    const writeField = (label: string, value: string, width = 370) => {
      doc
        .font('Helvetica-Bold')
        .fontSize(10)
        .fillColor('#1e293b')
        .text(`${label}: `, { continued: true, width })
        .font('Helvetica')
        .fillColor('#0f172a')
        .text(value);
      doc.moveDown(0.3);
    };

    doc.x = 40;
    doc.y = topSectionY;
    writeField('Admit Card Number', input.admitCardNumber);
    writeField('Candidate Name', input.candidateName);
    writeField('Application Reference', input.referenceNumber ?? input.applicationId);
    writeField('Application ID', input.applicationId);
    writeField('Date of Birth', input.dateOfBirth ?? 'On file');
    writeField('Category', input.category ?? 'General');
    writeField(
      'Accessibility / Scribe',
      `PwBD: ${input.disabilityStatus ? 'Yes' : 'No'} | Scribe: ${input.requiresScribe ? 'Yes' : 'No'}`,
    );

    doc.y = Math.max(doc.y, photoY + 145);
    doc
      .moveTo(40, doc.y)
      .lineTo(555, doc.y)
      .strokeColor('#cbd5e1')
      .stroke();
    doc.moveDown(0.8);

    // Examination & Centre Details
    doc
      .font('Helvetica-Bold')
      .fontSize(12)
      .fillColor('#0f172a')
      .text('Allocated Examination Centre & Schedule');
    doc.moveDown(0.4);

    writeField('Centre Name', input.centreName, 510);
    writeField('Centre Code', input.centreCode, 510);
    writeField('District', input.districtName ?? 'Telangana', 510);
    writeField('Complete Address', input.fullAddress, 510);
    writeField('Examination Date', input.examDate ?? 'To be notified', 510);
    writeField('Examination Shift', input.shift ?? 'To be notified', 510);
    writeField('Exam ID', input.examId, 510);

    doc.moveDown(0.6);
    doc
      .moveTo(40, doc.y)
      .lineTo(555, doc.y)
      .strokeColor('#cbd5e1')
      .stroke();
    doc.moveDown(0.8);

    // QR Code Verification Section
    const qrY = doc.y;
    doc.image(qrBuffer, 40, qrY, { width: 110, height: 110 });
    doc
      .font('Helvetica-Bold')
      .fontSize(10)
      .fillColor('#0f172a')
      .text('Verifiable QR Code Identifier', 165, qrY + 8);
    doc
      .font('Helvetica')
      .fontSize(9)
      .fillColor('#334155')
      .text(input.qrCodePayload, 165, qrY + 26, { width: 380 });
    doc
      .fontSize(8)
      .fillColor('#64748b')
      .text(
        'Bring a printed copy of this Admit Card and a valid original photo ID to the allotted examination centre.',
        165,
        qrY + 70,
        { width: 380 },
      );

    doc.end();
  });

  const checksumSha256 = createHash('sha256').update(pdfBuffer).digest('hex');
  return { pdfBuffer, checksumSha256 };
}
