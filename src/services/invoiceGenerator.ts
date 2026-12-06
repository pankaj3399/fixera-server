/**
 * Invoice Generation Service
 * Generates PDF invoices for completed bookings
 */

import PDFDocument from "pdfkit";
import path from "node:path";
import InvoiceSequence from "../models/invoiceSequence";
import PlatformSettings from "../models/platformSettings";
import { getVATExplanation, isEUCountry } from "../utils/vat";
import { formatCurrency } from "../utils/payment";
import {
  parseVatCountryCode,
  resolveSupplierInvoiceVatDecision,
} from "../utils/vatManagement";
import {
  calculateInvoiceSideTotals,
  calculateSupplierInvoiceNet,
  getCustomerExtraCostNet,
  resolveExtraCostScale,
  resolveCustomerExtraCostScale,
  apportionCents,
  scaledSupplierRepeatBuyerDiscount,
  resolveSupplierRepeatBuyerDiscount,
} from "../utils/invoiceAccounting";
import {
  formatVatAnswerWithUnit,
  resolveInvoiceServiceUnit,
  tryNormalizeInvoiceUnit,
} from "../utils/invoiceUnits";
import { invoiceSettledServiceLines } from "../utils/invoiceSettlements";
import { normalizeInvoiceBasis } from "../utils/milestoneInvoice";
import { quoteAmountIncludesSelectedExtras } from "../utils/payment";
import { getExtraCostQuantity, reconcileUnitPrice } from "../utils/invoiceLineQuantity";
import { resolveInvoiceCommissionPercent } from "../utils/invoiceCommission";
import { commissionedExtraCostAmount, customerUnitPrice } from "../utils/customerPricing";
import { getInvoicePayment } from "../utils/invoiceSettlement";
import ServiceConfiguration from "../models/serviceConfiguration";
import { formatBookingDocumentDate, resolveBookingEmailTimeZone } from "../utils/bookingEmailDates";

interface InvoiceData {
  invoiceNumber: string;
  invoiceDate: Date;
  bookingNumber: string;
  documentType?: "invoice" | "credit_note";
  relatedInvoiceNumber?: string;

  // Customer info
  customer: {
    name: string;
    email: string;
    businessName?: string;
    address?: string;
    postalCode?: string;
    city?: string;
    country?: string;
    vatNumber?: string;
  };

  // Professional info
  professional: {
    name: string;
    companyName?: string;
    address?: string;
    postalCode?: string;
    city?: string;
    country?: string;
    vatNumber?: string;
  };

  // Payment details
  payment: {
    netAmount: number;
    vatAmount: number;
    vatRate: number;
    totalWithVat: number;
    currency: string;
    reverseCharge?: boolean;
    vatLabel?: string;
  };

  // Service description
  serviceDescription: string;
  lineItems?: {
    description: string;
    amount: number;
    vatRate?: number;
    vatLabel?: string;
    quantity?: number;
    unitPrice?: number;
    unit?: string;
  }[];
  discounts?: { label: string; amount: number }[];
  actualStartDate?: Date;
  actualEndDate?: Date;
  /** IANA zone the booking is planned in; dates print as that local day. */
  timeZone?: string;
  /** Partial-refund facts, rendered as an original-total/refund block. */
  refund?: {
    date?: Date | string;
    amount: number;
    reason?: string;
    description?: string;
    originalTotal?: number;
  };
  selfBilling?: boolean;
  issuer?: {
    name?: string;
    vatNumber?: string;
    street?: string;
    city?: string;
    postalCode?: string;
    country?: string;
  };

  // VAT explanation
  vatExplanation?: string;

  /** What was already paid through Fixtract, so the invoice does not read as payable. */
  settlement?: { paidAmount: number; dueAmount: number };
}

export type ManualInvoiceLine = {
  description: string;
  amount: number;
  vatRate: number;
  vatLabel?: string;
  quantity?: number;
  unitPrice?: number;
  unit?: string;
};

export type ManualInvoicePartyOverride = {
  name?: string;
  email?: string;
  businessName?: string;
  address?: string;
  postalCode?: string;
  city?: string;
  country?: string;
  vatNumber?: string;
};

export type ManualInvoiceOverride = {
  lines: ManualInvoiceLine[];
  serviceDescription?: string;
  payment: {
    netAmount: number;
    vatAmount: number;
    vatRate: number;
    totalWithVat: number;
    currency: string;
    reverseCharge?: boolean;
    vatLabel?: string;
  };
  customer?: ManualInvoicePartyOverride;
  professional?: ManualInvoicePartyOverride;
};

export interface InvoiceBooking {
  _id: { toString(): string } | string;
  bookingNumber?: string;
  serviceConfigurationId?: string;
  location?: {
    address?: string;
    city?: string;
    country?: string;
    postalCode?: string;
  };
  quote?: { description?: string; amount?: number };
  rfqData?: { description?: string; serviceType?: string };
  quoteVersions?: Array<{
    version?: number;
    customerTotals?: { commissionPercent?: number };
    scope?: string;
    description?: string;
    pricingLines?: { description: string; price: number; vatRate?: number; vatLabel?: string }[];
    materials?: Array<{ name: string; quantity?: string | number; unit?: string; description?: string }>;
    totalAmount?: number;
  }>;
  currentQuoteVersion?: number;
  project?: {
    title?: string;
    category?: string;
    service?: string;
    serviceConfigurationId?: string;
    areaOfWork?: string;
    vatProfessionalAnswers?: Array<{ fieldName?: string; value?: unknown }>;
    extraOptions?: Array<{ name?: string; _id?: string }>;
    subprojects?: Array<{
      title?: string;
      name?: string;
      description?: string;
      materialsIncluded?: boolean;
      materials?: Array<{ name: string; quantity?: string | number; unit?: string; description?: string }>;
    }>;
  };
  customer: {
    name: string;
    email: string;
    customerType?: string;
    businessName?: string;
    companyAddress?: {
      address?: string;
      city?: string;
      country?: string;
      postalCode?: string;
    };
    vatNumber?: string;
    location?: {
      address?: string;
      city?: string;
      country?: string;
      postalCode?: string;
    };
  };
  professional: {
    name: string;
    vatNumber?: string;
    businessInfo?: {
      companyName?: string;
      address?: string;
      city?: string;
      country?: string;
      postalCode?: string;
    };
  };
  payment: {
    netAmount?: number;
    vatAmount?: number;
    vatRate?: number;
    totalWithVat?: number;
    currency?: string;
    reverseCharge?: boolean;
    vatLabel?: string;
    professionalPayout?: number;
    extraCostAmount?: number;
    extraCostCustomerNetAmount?: number;
    extraCostVatAmount?: number;
    extraCostPlatformFee?: number;
    extraCostCustomerDiscount?: number;
    vatBreakdown?: { description: string; netAmount: number; vatRate: number; vatAmount: number }[];
    discount?: {
      loyaltyAmount?: number;
      repeatBuyerAmount?: number;
      pointsDiscountAmount?: number;
      codeDiscountAmount?: number;
      referralDiscountAmount?: number;
      codeLabel?: string;
      totalDiscount?: number;
    };
  };
  actualStartDate?: Date;
  actualEndDate?: Date;
  scheduledStartDate?: Date;
  scheduledExecutionEndDate?: Date;
  extraCosts?: {
    name: string;
    amount: number;
    justification?: string;
    type?: string;
    estimatedUnits?: number;
    actualUnits?: number;
    unitPrice?: number;
  }[];
  extraCostTotal?: number;
  selectedExtraOptions?: Array<{ extraOptionId?: string; bookedPrice?: number; name?: string }>;
  selectedSubprojectIndex?: number;
  subprojects?: Array<{ title?: string; description?: string }>;
  checkoutSnapshot?: {
    pricingType?: "fixed" | "unit";
    unitAmount?: number;
    quantity?: number;
    baseSubtotal?: number;
    extraOptionsTotal?: number;
  };
  vatDecision?: {
    country?: string;
    propertyNature?: "movable" | "immovable";
    exemptFromBelgianReverseCharge?: boolean;
    answers?: Array<{ fieldName: string; value: unknown }>;
    explanation?: string;
  };
  __manualInvoiceLines?: ManualInvoiceLine[];
}

/** Apply party corrections to a plain booking object without spreading a hydrated Mongoose document. */
export const applyManualInvoicePartyOverrides = <T extends InvoiceBooking>(
  booking: T,
  override: ManualInvoiceOverride,
): T => {
  const baseBooking = typeof (booking as any).toObject === "function" ? (booking as any).toObject() : booking;
  const customerOverride = override.customer;
  const professionalOverride = override.professional;
  return {
    ...(baseBooking as any),
    customer: customerOverride
      ? {
          ...(baseBooking.customer || {}),
          name: customerOverride.name ?? baseBooking.customer?.name,
          email: customerOverride.email ?? baseBooking.customer?.email,
          businessName: customerOverride.businessName ?? baseBooking.customer?.businessName,
          vatNumber: customerOverride.vatNumber ?? baseBooking.customer?.vatNumber,
          companyAddress: {
            ...(baseBooking.customer?.companyAddress || {}),
            address: customerOverride.address ?? baseBooking.customer?.companyAddress?.address,
            postalCode: customerOverride.postalCode ?? baseBooking.customer?.companyAddress?.postalCode,
            city: customerOverride.city ?? baseBooking.customer?.companyAddress?.city,
            country: customerOverride.country ?? baseBooking.customer?.companyAddress?.country,
          },
        }
      : baseBooking.customer,
    professional: professionalOverride
      ? {
          ...(baseBooking.professional || {}),
          name: professionalOverride.name ?? baseBooking.professional?.name,
          vatNumber: professionalOverride.vatNumber ?? baseBooking.professional?.vatNumber,
          businessInfo: {
            ...(baseBooking.professional?.businessInfo || {}),
            companyName: professionalOverride.businessName ?? baseBooking.professional?.businessInfo?.companyName,
            address: professionalOverride.address ?? baseBooking.professional?.businessInfo?.address,
            postalCode: professionalOverride.postalCode ?? baseBooking.professional?.businessInfo?.postalCode,
            city: professionalOverride.city ?? baseBooking.professional?.businessInfo?.city,
            country: professionalOverride.country ?? baseBooking.professional?.businessInfo?.country,
          },
        }
      : baseBooking.professional,
  } as T;
};

const roundInvoiceMoney = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;

/**
 * Scales rendered line amounts (and their unit prices) so the line sum equals
 * `target`. Customer invoices display the full service price and show the
 * loyalty/points/code discounts on separate discount lines; the printed total
 * then equals the sum of every line instead of mixing discounted line amounts
 * with a discount line that was already applied.
 */
export const scaleLineItemsToTotal = <T extends { amount: number; unitPrice?: number }>(
  lines: T[],
  target: number,
): T[] => {
  if (lines.length === 0) return lines;
  const currentTotal = lines.reduce((sum, line) => sum + (Number(line.amount) || 0), 0);
  if (!Number.isFinite(currentTotal) || Math.abs(currentTotal) < 0.005) return lines;
  const factor = target / currentTotal;
  const scaled = lines.map((line) => ({
    ...line,
    amount: roundInvoiceMoney(Number(line.amount) * factor),
    ...(line.unitPrice != null ? { unitPrice: roundInvoiceMoney(Number(line.unitPrice) * factor) } : {}),
  }));
  const drift = roundInvoiceMoney(target - scaled.reduce((sum, line) => sum + line.amount, 0));
  if (Math.abs(drift) >= 0.01) {
    const lastIndex = scaled.length - 1;
    scaled[lastIndex] = { ...scaled[lastIndex], amount: roundInvoiceMoney(scaled[lastIndex].amount + drift) };
  }
  return scaled;
};

/**
 * One-line service address for the invoice service description. The booking
 * location is the address entered in the final booking-wizard step; company
 * and profile addresses are only used as a fallback for legacy bookings.
 */
export const formatInvoiceServiceAddress = (booking: InvoiceBooking): string | undefined => {
  const location = booking.location
    || (booking.customer?.companyAddress ? { ...booking.customer.companyAddress } : undefined)
    || (booking.customer?.location ? { ...booking.customer.location } : undefined);
  if (!location) return undefined;
  const cityLine = [location.postalCode, location.city].filter(Boolean).join(" ");
  const parts = [location.address, cityLine, location.country].filter(Boolean);
  return parts.length > 0 ? parts.join(", ") : undefined;
};

/**
 * Generate invoice number
 * Format: FIX-YYYY-NNNNNN (customer) / SUP-YYYY-NNNNNN (self-bill)
 */
export async function generateInvoiceNumber(prefix: "FIX" | "SUP" | "INV" = "FIX"): Promise<string> {
  const year = new Date().getFullYear();
  const kind = prefix === "SUP" ? "supplier_invoice" : "invoice";
  const sequence = await InvoiceSequence.findOneAndUpdate(
    { year, kind },
    {
      $setOnInsert: { year, kind },
      $inc: { value: 1 },
    },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );

  if (!sequence) {
    throw new Error("Failed to generate invoice sequence");
  }

  return `${prefix}-${year}-${String(sequence.value).padStart(6, "0")}`;
}

export async function generateCreditNoteNumber(prefix?: "FIX" | "SUP"): Promise<string> {
  const year = new Date().getFullYear();
  const kind = prefix === "SUP" ? "supplier_credit_note" : "credit_note";
  const sequence = await InvoiceSequence.findOneAndUpdate(
    { year, kind },
    {
      $setOnInsert: { year, kind },
      $inc: { value: 1 },
    },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );

  if (!sequence) {
    throw new Error("Failed to generate credit note sequence");
  }

  return `${prefix ? `${prefix}-` : ""}CN-${year}-${String(sequence.value).padStart(6, "0")}`;
}

/**
 * Generate PDF invoice
 * Returns Buffer that can be uploaded to S3
 */
export async function generateInvoicePDF(data: InvoiceData): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    try {
      // Reserve a footer band below the normal content margin so flowing text
      // (long service descriptions) can never run into the thank-you/page-number
      // block. Footer content is drawn into this band in the page loop below.
      const CONTENT_MARGIN = 50;
      const FOOTER_BAND = 60;
      const doc = new PDFDocument({
        size: "A4",
        margins: { top: CONTENT_MARGIN, left: CONTENT_MARGIN, right: CONTENT_MARGIN, bottom: CONTENT_MARGIN + FOOTER_BAND },
        bufferPages: true,
      });
      const buffers: Buffer[] = [];
      const invoiceDate =
        data.invoiceDate instanceof Date ? data.invoiceDate : new Date(data.invoiceDate);
      const invoiceDateText = Number.isNaN(invoiceDate.getTime())
        ? new Date().toLocaleDateString("en-GB")
        : invoiceDate.toLocaleDateString("en-GB");

      doc.on("data", buffers.push.bind(buffers));
      doc.on("end", () => {
        const pdfData = Buffer.concat(buffers);
        resolve(pdfData);
      });
      doc.on("error", (error) => {
        reject(error);
      });

      // Header: logo only on top. Platform info lives in the footer.
      // For self-billed documents the professional remains the legal
      // supplier; the platform is only the preparer of the document.
      const issuer = data.issuer || {};
      doc.image(path.resolve(__dirname, "../../assets/fixtract-logo.png"), 50, 50, { fit: [140, 50] });

      // Invoice title
      doc.fontSize(20).text(data.documentType === "credit_note" ? "CREDIT NOTE" : "INVOICE", 400, 50, { align: "right" });

      // Invoice details
      doc
        .fontSize(10)
        .text(`${data.documentType === "credit_note" ? "Credit note" : "Invoice"} #: ${data.invoiceNumber}`, 400, 75, { align: "right" })
        .text(`Date: ${invoiceDateText}`, 400, 90, { align: "right" })
        .text(`Booking #: ${data.bookingNumber}`, 400, 105, { align: "right" });
      if (data.relatedInvoiceNumber) {
        doc.text(`Related invoice: ${data.relatedInvoiceNumber}`, 400, 120, { align: "right" });
      }

      // Horizontal line
      doc.moveTo(50, 130).lineTo(550, 130).stroke();

      // Bill To section
      doc.fontSize(12).text("BILL TO:", 50, 150);

      doc.fontSize(10).text(data.customer.businessName || data.customer.name, 50, 170).text(data.customer.email, 50, 185);

      if (data.customer.address) {
        doc.text(data.customer.address, 50, 200);
      }
      if (data.customer.city && data.customer.country) {
        doc.text(`${data.customer.postalCode ? `${data.customer.postalCode} ` : ""}${data.customer.city}, ${data.customer.country}`, 50, 215);
      }
      if (data.customer.vatNumber) {
        doc.text(`VAT: ${data.customer.vatNumber}`, 50, 230);
      }

      // Supplier section (the professional is the legal supplier of the service)
      doc.fontSize(12).text(data.selfBilling ? "SUPPLIER:" : "SERVICE PROVIDER:", 320, 150);

      doc.fontSize(10).text(data.professional.companyName || data.professional.name, 320, 170);

      if (data.professional.address) {
        doc.text(data.professional.address, 320, 185);
      }
      if (data.professional.city && data.professional.country) {
        doc.text(`${data.professional.postalCode ? `${data.professional.postalCode} ` : ""}${data.professional.city}, ${data.professional.country}`, 320, 200);
      }
      if (data.professional.vatNumber) {
        doc.text(`VAT: ${data.professional.vatNumber}`, 320, 215);
      }
      if (data.selfBilling) {
        doc.text("Prepared and sent on behalf of the supplier.", 320, 230, { width: 230 });
      }

      // Service description — render as flowing text so long descriptions
      // paginate naturally instead of overflowing a fixed-height coordinate.
      doc.fontSize(12).text("SERVICE DESCRIPTION:", 50, 280);
      const descriptionWidth = 500;
      doc.fontSize(10);
      doc.text(data.serviceDescription || " ", 50, 300, { width: descriptionWidth });

      const dateLines = [
        data.actualStartDate ? formatBookingDocumentDate(data.actualStartDate, data.timeZone) : undefined,
        data.actualEndDate ? formatBookingDocumentDate(data.actualEndDate, data.timeZone) : undefined,
      ].map((label, index) => label ? `${index === 0 ? "Actual start date" : "Actual end date"}: ${label}` : undefined)
        .filter(Boolean);

      // Bottom of the usable content area. The document's bottom margin already
      // reserves the footer band, so content simply stops at maxY/page bottom.
      const contentBottom = () => doc.page.height - doc.page.margins.bottom;
      const contentTop = () => doc.page.margins.top;
      const ensureSpace = (needed: number) => {
        if (doc.y + needed > contentBottom()) {
          doc.addPage();
          doc.y = contentTop();
        }
      };

      if (dateLines.length > 0) {
        ensureSpace(28);
        doc.text(dateLines.join("\n"), 50, doc.y + 6, { width: descriptionWidth });
      }

      // Invoice table (flows below the variable-height description).
      ensureSpace(46);
      let rowY = doc.y + 12;

      doc
        .font("Helvetica-Bold")
        .fontSize(10)
        .text("Description", 50, rowY, { width: 300 })
        .text("Qty", 360, rowY, { align: "right", width: 35 })
        .text("Unit price", 395, rowY, { align: "right", width: 70 })
        .text("Amount", 475, rowY, { align: "right", width: 75 });
      doc.font("Helvetica");

      // Line
      doc.moveTo(50, rowY + 18).lineTo(550, rowY + 18).stroke();
      doc.y = rowY + 24;

      const lineItems = data.lineItems?.length
        ? data.lineItems
        : [{ description: "Service Amount", amount: data.payment.netAmount, vatRate: data.payment.vatRate }];
      for (const item of lineItems) {
        const vatSuffix = data.payment.reverseCharge
          ? " (Reverse Charge)"
          : item.vatRate != null
            ? ` (${item.vatRate}% VAT)`
            : "";
        const quantity = Number(item.quantity);
        const hasQuantity = item.quantity != null && Number.isFinite(quantity) && quantity !== 0;
        let unitPrice = Number(hasQuantity ? reconcileUnitPrice(item.amount, quantity, item.unitPrice) : item.unitPrice ?? Number.NaN);
        if (data.documentType === "credit_note" && Number.isFinite(unitPrice)) {
          unitPrice = Math.abs(unitPrice);
        }
        const descriptionText = `${item.description}${vatSuffix}`;
        const rowHeight = Math.max(
          20,
          doc.heightOfString(descriptionText, { width: 300 }) + 6,
        );
        ensureSpace(rowHeight);
        const y = doc.y;
        doc
          .text(descriptionText, 50, y, { width: 300 })
          .text(hasQuantity ? `${quantity}${item.unit ? ` ${item.unit}` : ""}` : "", 360, y, { align: "right", width: 35 })
          .text(Number.isFinite(unitPrice) ? formatCurrency(unitPrice, data.payment.currency) : "", 395, y, { align: "right", width: 70 })
          .text(formatCurrency(item.amount, data.payment.currency), 475, y, { align: "right", width: 75 });
        doc.y = y + rowHeight;
      }

      rowY = doc.y;
      for (const discount of data.discounts || []) {
        ensureSpace(20);
        rowY = doc.y;
        const discountAmountLabel = discount.amount < 0
          ? formatCurrency(Math.abs(discount.amount), data.payment.currency)
          : `-${formatCurrency(Math.abs(discount.amount), data.payment.currency)}`;
        doc
          .text(discount.label, 50, rowY)
          .text(discountAmountLabel, 450, rowY, { align: "right" });
        doc.y = rowY + 20;
      }

      // Partial refund (Point 5 round 5): one deduction line after the
      // service and discount lines, so every line adds up to the total. The
      // label wraps inside the description column (it used to run over the
      // quantity and unit price columns); no separate "Original total" line.
      if (data.refund && data.refund.amount > 0) {
        const refundDateText = formatBookingDocumentDate(data.refund.date, data.timeZone);
        const refundDateLabel = refundDateText ? ` (${refundDateText})` : "";
        const refundLabel = `Refund${data.refund.reason ? `: ${data.refund.reason}` : ""}${refundDateLabel}`;
        const refundRowHeight = Math.max(20, doc.heightOfString(refundLabel, { width: 300 }) + 6);
        ensureSpace(refundRowHeight);
        rowY = doc.y;
        doc
          .text(refundLabel, 50, rowY, { width: 300 })
          .text(`-${formatCurrency(data.refund.amount, data.payment.currency)}`, 475, rowY, { align: "right", width: 75 });
        doc.y = rowY + refundRowHeight;
        if (data.refund.description) {
          doc.fontSize(9);
          const descriptionHeight = doc.heightOfString(data.refund.description, { width: 300 }) + 6;
          ensureSpace(descriptionHeight);
          rowY = doc.y;
          doc.text(data.refund.description, 50, rowY, { width: 300 });
          doc.fontSize(10);
          doc.y = rowY + descriptionHeight;
        }
      }

      // VAT
      if (data.payment.reverseCharge) {
        ensureSpace(20);
        rowY = doc.y;
        doc
          .text("VAT (Reverse charge)", 50, rowY)
          .text(formatCurrency(0, data.payment.currency), 450, rowY, { align: "right" });
        doc.y = rowY + 20;
      } else if (data.payment.vatAmount !== 0) {
        ensureSpace(20);
        rowY = doc.y;
        doc
          .text(`VAT (${data.payment.vatRate}%)`, 50, rowY)
          .text(formatCurrency(data.payment.vatAmount, data.payment.currency), 450, rowY, { align: "right" });
        doc.y = rowY + 20;
      }

      // Total
      ensureSpace(40);
      rowY = doc.y;
      doc.moveTo(50, rowY).lineTo(550, rowY).stroke();
      doc
        .font("Helvetica-Bold")
        .fontSize(12)
        .text("TOTAL", 50, rowY + 10)
        .text(formatCurrency(data.payment.totalWithVat, data.payment.currency), 450, rowY + 10, { align: "right" });
      doc.font("Helvetica");
      doc.y = rowY + 28;

      if (data.settlement) {
        ensureSpace(44);
        rowY = doc.y;
        doc
          .fontSize(10)
          .fillColor("#15803d")
          .text(data.settlement.dueAmount > 0 ? "Paid via Fixtract" : "PAID via Fixtract", 50, rowY)
          .text(formatCurrency(data.settlement.paidAmount, data.payment.currency), 450, rowY, { align: "right" })
          .fillColor("#000000")
          .font("Helvetica-Bold")
          .text("Amount due", 50, rowY + 16)
          .text(formatCurrency(data.settlement.dueAmount, data.payment.currency), 450, rowY + 16, { align: "right" })
          .font("Helvetica");
        doc.y = rowY + 36;
        // The lines show full prices; say why the paid amount is lower.
        if (data.discounts?.length) {
          ensureSpace(16);
          rowY = doc.y;
          doc
            .fontSize(8)
            .fillColor("#555555")
            .text("The total and the amount paid already include the discounts listed above.", 50, rowY, { width: 500 })
            .fillColor("#000000")
            .fontSize(10);
          doc.y = rowY + 14;
        }
      }

      // VAT explanation
      if (data.vatExplanation) {
        ensureSpace(24);
        doc.fontSize(9).text(data.vatExplanation, 50, doc.y + 8, { width: 500, align: "left" });
        doc.fontSize(10);
      }

      // Footer + page numbers: drawn on every buffered page, inside the reserved
      // footer band. Lower the bottom margin only while drawing the footer so
      // PDFKit does not append a blank page for text below the content margin.
      const platformLine = [issuer.name || "Fixtract", issuer.street, [issuer.postalCode, issuer.city].filter(Boolean).join(" "), issuer.country].filter(Boolean).join(" · ");
      const platformVatLine = issuer.vatNumber ? `VAT: ${issuer.vatNumber}` : undefined;
      const pageRange = doc.bufferedPageRange();
      for (let pageIndex = pageRange.start; pageIndex < pageRange.start + pageRange.count; pageIndex += 1) {
        doc.switchToPage(pageIndex);
        doc.page.margins.bottom = CONTENT_MARGIN;
        const footerY = doc.page.height - CONTENT_MARGIN - 52;
        const pageNumberY = doc.page.height - CONTENT_MARGIN - 12;
        doc
          .fontSize(8)
          .fillColor("#000000")
          .text("Thank you for using Fixtract!", 50, footerY, { align: "center", width: 500 })
          .text("This invoice was generated automatically by the Fixtract platform.", 50, footerY + 10, { align: "center", width: 500 });
        if (platformLine) {
          doc.text(platformLine, 50, footerY + 20, { align: "center", width: 500 });
        }
        if (platformVatLine) {
          doc.text(platformVatLine, 50, footerY + 30, { align: "center", width: 500 });
        }
        doc
          .fontSize(8)
          .fillColor("#666666")
          .text(`Page ${pageIndex - pageRange.start + 1} of ${pageRange.count}`, 50, pageNumberY, {
            align: "center",
            width: 500,
          })
          .fillColor("#000000");
      }

      // Finalize PDF
      doc.end();
    } catch (error) {
      reject(error);
    }
  });
}

/**
 * Generate invoice for a booking
 * This should be called after payment is captured
 */
export async function generateBookingInvoice(
  booking: InvoiceBooking,
  options?: {
    creditNote?: boolean;
    relatedInvoiceNumber?: string;
    kind?: "customer" | "self_bill";
    manualOverride?: ManualInvoiceOverride;
    /**
     * Partial-refund credit: render the override lines and totals verbatim
     * (no rescaling to the stored payment, no plug/adjustment lines, no
     * refund block — the credit itself documents the refund). Only used with
     * manualOverride; the regular manual-correction path is untouched.
     */
    exactManualAmounts?: boolean;
  }
): Promise<{ invoiceNumber: string; pdfBuffer: Buffer }> {
  const manualOverride = options?.manualOverride;
  const exactCredit = Boolean(options?.exactManualAmounts && manualOverride);
  if (manualOverride) {
    booking = applyManualInvoicePartyOverrides(booking, manualOverride);
    booking = {
      ...(booking as any),
      payment: {
        ...(booking.payment as any),
        ...manualOverride.payment,
        vatBreakdown: manualOverride.lines.map((line) => ({
          description: line.description,
          netAmount: line.amount,
          vatRate: line.vatRate,
          vatAmount: manualOverride.payment.reverseCharge ? 0 : Math.round(line.amount * line.vatRate) / 100,
          vatLabel: line.vatLabel,
        })),
      },
      selectedExtraOptions: [],
      extraCosts: [],
      __manualInvoiceLines: manualOverride.lines,
    } as InvoiceBooking;
  }
  const kind = options?.kind || "customer";
  const sign = options?.creditNote ? -1 : 1;

  const customer = booking.customer;
  const professional = booking.professional;
  const customerCountry = parseVatCountryCode(
    booking.vatDecision?.country || booking.location?.country || customer.companyAddress?.country || customer.location?.country,
  );
  const settings = await PlatformSettings.getCurrentConfig();
  // Load VAT question units (for answer rendering) and pricing options (unit
  // fallback) from the service configuration. Best-effort, never blocks.
  try {
    const configId = (booking as any)?.project?.serviceConfigurationId || (booking as any)?.serviceConfigurationId;
    const projectCategory = (booking as any)?.project?.category;
    const projectService = (booking as any)?.project?.service;
    const configSelect = "vatManagement vatManagement.reducedVatQuestions vatManagement.professionalVatQuestions pricingOptions";
    const config = configId
      ? await ServiceConfiguration.findById(configId).select(configSelect).lean()
      : projectCategory && projectService
        ? await ServiceConfiguration.findOne({
            category: projectCategory,
            service: projectService,
          }).select(configSelect).lean()
        : null;
    if (config?.vatManagement) {
      (booking as any).__vatQuestionConfig = config.vatManagement;
    }
    if (Array.isArray((config as any)?.pricingOptions)) {
      (booking as any).__serviceConfigPricingOptions = (config as any).pricingOptions;
    }
  } catch {
    // ignore, answers render without units
  }
  const professionalCountry = parseVatCountryCode(professional.businessInfo?.country);
  const issuerCountry = parseVatCountryCode(settings.companyAddress?.country);
  if (!customerCountry) {
    throw new Error("Cannot generate invoice: customer/service VAT country is missing or invalid.");
  }
  if (!professionalCountry) {
    throw new Error("Cannot generate invoice: professional business country is missing or invalid.");
  }
  if (!issuerCountry) {
    throw new Error("Cannot generate invoice: platform VAT country is missing or invalid.");
  }
  // Validate all accounting parties before reserving a sequence number. A
  // malformed booking must not create a permanent sequence gap or orphaned
  // invoice artifact in object storage.
  const invoiceNumber = options?.creditNote
    ? await generateCreditNoteNumber(kind === "self_bill" ? "SUP" : "FIX")
    : await generateInvoiceNumber(kind === "self_bill" ? "SUP" : "FIX");
  const invoiceDate = new Date();
  const currentQuote = booking.quoteVersions?.find((quote) => quote.version === booking.currentQuoteVersion)
    || booking.quoteVersions?.[booking.quoteVersions.length - 1];
  // Commission is needed before the lines are built: milestone bookings bill
  // the full amount of all milestones + options (the stored payment fields
  // only carry the last charged milestone), and a partial refund reduces the
  // service base the lines scale to.
  // FT3-25a: direct checkouts carry no quote totals (see invoiceCommission).
  const commissionPercent = resolveInvoiceCommissionPercent(booking, (settings as any)?.commissionPercent);
  const basis = normalizeInvoiceBasis(booking, commissionPercent);
  const checkoutQuantity = booking.checkoutSnapshot?.pricingType === "unit"
    ? Number(booking.checkoutSnapshot.quantity)
    : undefined;
  const checkoutUnitPrice = booking.checkoutSnapshot?.pricingType === "unit"
    ? Number(booking.checkoutSnapshot.unitAmount)
    : undefined;
  // Real service unit from the project pricing (m², hour...), falling back to
  // the service configuration's pricing option. Unknown/malformed values are
  // skipped rather than aborting invoice generation.
  const selectedSubprojectForUnit =
    typeof booking.selectedSubprojectIndex === "number" &&
    Array.isArray(booking.project?.subprojects) &&
    booking.selectedSubprojectIndex >= 0 &&
    booking.selectedSubprojectIndex < booking.project.subprojects.length
      ? booking.project.subprojects[booking.selectedSubprojectIndex]
      : undefined;
  const checkoutUnit = resolveInvoiceServiceUnit({
    checkoutUnit: (booking.checkoutSnapshot as any)?.unit,
    subprojectUnit: (selectedSubprojectForUnit as any)?.pricing?.unit,
    pricingType:
      (selectedSubprojectForUnit as any)?.pricing?.type || booking.checkoutSnapshot?.pricingType,
    pricingOptions: (booking as any).__serviceConfigPricingOptions,
  });
  const manualLines = (booking as any).__manualInvoiceLines as ManualInvoiceLine[] | undefined;
  const quotePricingLines = currentQuote?.pricingLines?.map((line, index) => ({
    description: line.description,
    amount: line.price * sign,
    vatRate: line.vatRate,
    ...(index === 0 && Number.isFinite(checkoutQuantity) && Number.isFinite(checkoutUnitPrice)
      ? { quantity: checkoutQuantity, unitPrice: checkoutUnitPrice, ...(checkoutUnit ? { unit: checkoutUnit } : {}) }
      : {}),
  })) || [];
  const quoteLines = manualLines?.length
    ? manualLines.map((line) => ({
        description: line.description,
        amount: line.amount * sign,
        vatRate: line.vatRate,
        vatLabel: line.vatLabel,
        quantity: line.quantity,
        unitPrice: line.unitPrice,
        unit: line.unit,
      }))
    // Milestone bookings: the stored VAT breakdown only covers the last
    // charged milestone, so the full-scope quote pricing lines describe the
    // billed service instead.
    : basis.milestoneActive
    ? scaleLineItemsToTotal(invoiceSettledServiceLines(booking).map(line => ({ ...line, amount: line.amount * sign })), basis.preRefundServiceNet * sign)
    : basis.useQuotePricingLines && quotePricingLines.length > 0
    ? quotePricingLines
    : booking.payment.vatBreakdown?.length
    ? booking.payment.vatBreakdown.map((line, index) => ({
        description: line.description,
        amount: line.netAmount * sign,
        vatRate: line.vatRate,
        ...(index === 0 && Number.isFinite(checkoutQuantity) && Number.isFinite(checkoutUnitPrice)
          ? { quantity: checkoutQuantity, unitPrice: checkoutUnitPrice, ...(checkoutUnit ? { unit: checkoutUnit } : {}) }
          : {}),
      }))
    : quotePricingLines;

  const selectedSubproject =
    typeof booking.selectedSubprojectIndex === "number" &&
    Array.isArray(booking.project?.subprojects) &&
    booking.selectedSubprojectIndex >= 0 &&
    booking.selectedSubprojectIndex < booking.project.subprojects.length
      ? booking.project.subprojects[booking.selectedSubprojectIndex]
      : undefined;

  const selfBilling = kind === "self_bill";

  const fallbackReverseChargeHeuristic =
    (booking.payment.vatRate ?? 0) === 0 &&
    (booking.payment.vatAmount ?? 0) === 0 &&
    isEUCountry(customerCountry);
  const reverseCharge =
    booking.payment.reverseCharge !== undefined
      ? booking.payment.reverseCharge
      : fallbackReverseChargeHeuristic;

  // Milestone bookings render the full-scope quote pricing lines when
  // available; the stored breakdown only covers the last charged milestone.
  // Whether options are appended is decided below by the same net comparison
  // as for every other booking, so they are never counted twice.
  // Exact partial-refund credits carry a single self-contained line instead.
  const optionLines = exactCredit
    ? []
    : (booking.selectedExtraOptions || []).map((option) => {
        const projectOption = (booking as any).project?.extraOptions?.find(
          (entry: any, index: number) =>
            String(entry?._id || index) === String(option.extraOptionId) ||
            String(index) === String(option.extraOptionId)
        );
        return {
          description: `Option: ${projectOption?.name || option.name || option.extraOptionId || "Extra option"}`,
          amount: (option.bookedPrice ?? 0) * sign,
          vatRate: reverseCharge ? 0 : booking.payment.vatRate ?? 0,
        };
      });
  const rawExtraCostTotal = (booking.extraCosts || []).reduce((sum, cost) => sum + (Number(cost.amount) || 0), 0);
  // After an admin dispute resolution `extraCostTotal` is authoritative: the
  // lines still carry the originally requested amounts, so both invoice sides
  // render the resolved (possibly reduced or zeroed) amount instead.
  const resolvedExtraCostScale = manualLines?.length
    ? 1
    : resolveExtraCostScale(booking.extraCosts, booking.extraCostTotal);
  // The stored customer charge may already be for the resolved amount (13A).
  const customerExtraCostScale = manualLines?.length
    ? 1
    : resolveCustomerExtraCostScale(booking.payment, booking.extraCosts, booking.extraCostTotal);
  const customerExtraCostNet = roundInvoiceMoney(
    getCustomerExtraCostNet(booking.payment, rawExtraCostTotal) * customerExtraCostScale,
  );
  // Display extra costs at their price before the customer's loyalty discount;
  // the loyalty discount line carries that reduction so the total still
  // reconciles with the amount actually charged.
  const extraCostLoyaltyDiscount = roundInvoiceMoney(
    Math.max(0, Number(booking.payment.extraCostCustomerDiscount) || 0) * customerExtraCostScale,
  );
  const extraCostDisplayNet = roundInvoiceMoney(
    customerExtraCostNet + (customerExtraCostNet < 0 ? -extraCostLoyaltyDiscount : extraCostLoyaltyDiscount),
  );
  const extraCostScale = rawExtraCostTotal !== 0 ? extraCostDisplayNet / rawExtraCostTotal : 1;
  // Extra costs charged per unit (see customerPricing) show each line at its
  // own customer price, so a unit line keeps a whole-cent unit price even next
  // to other extra costs. Earlier charges keep the proportional split.
  const perLineExtraCosts = (booking.extraCosts || []).map((cost) => commissionedExtraCostAmount(cost as any, commissionPercent));
  const extraCostsChargedPerLine = !manualLines?.length && perLineExtraCosts.length > 0
    && Math.abs(roundInvoiceMoney(perLineExtraCosts.reduce((sum, amount) => sum + amount, 0)) - extraCostDisplayNet) < 0.005;
  // Proportional lines are split in whole cents so they add up exactly to
  // the customer extra-cost amount (13A round 3b).
  const proportionalExtraCostAmounts = apportionCents(
    extraCostDisplayNet,
    (booking.extraCosts || []).map((cost) => Number(cost.amount) || 0),
  );
  const extraCostLines = manualLines?.length ? [] : (booking.extraCosts || []).map((cost, index) => {
    const costUnit = tryNormalizeInvoiceUnit((cost as any).unit) || checkoutUnit;
    const unitDetail =
      cost.type === "unit_adjustment" &&
      Number.isFinite(cost.actualUnits) &&
      Number.isFinite(cost.estimatedUnits)
        ? ` (${cost.estimatedUnits} est. -> ${cost.actualUnits}${costUnit ? ` ${costUnit}` : ""} actual)`
        : cost.type === "unit_adjustment" && Number.isFinite(cost.actualUnits)
          ? ` (${cost.actualUnits}${costUnit ? ` ${costUnit}` : ""})`
          : "";
    const quantity = getExtraCostQuantity(cost);
    const line = {
      description: `Extra cost: ${cost.name}${unitDetail}${cost.justification ? ` - ${cost.justification}` : ""}`,
      amount: (extraCostsChargedPerLine
        ? perLineExtraCosts[index]
        : rawExtraCostTotal > 0 ? proportionalExtraCostAmounts[index] : cost.amount * extraCostScale) * sign,
      vatRate: reverseCharge ? 0 : booking.payment.vatRate ?? 0,
      quantity,
      unitPrice: Number.isFinite(Number(cost.unitPrice))
        ? (extraCostsChargedPerLine ? customerUnitPrice(Number(cost.unitPrice), commissionPercent) : Number(cost.unitPrice) * extraCostScale)
        : undefined,
      ...(quantity != null && costUnit ? { unit: costUnit } : {}),
    };
    // An admin-declined (zeroed) extra cost is excluded entirely, never
    // printed as a zero line.
    return Math.abs(line.amount) >= 0.005 ? line : undefined;
  }).filter((line): line is NonNullable<typeof line> => Boolean(line));
  // VAT is always charged on the discounted amount, matching the charged
  // payment, while the line items render full prices and the discount lines
  // carry the reduction. Manual overrides replace every line, including the
  // extra costs, so they never contribute an extra-cost net.
  const extraCostNet = manualLines?.length ? 0 : customerExtraCostNet;
  const extraCostVatRate = reverseCharge ? 0 : booking.payment.vatRate ?? 0;
  const extraCostVat = roundInvoiceMoney(extraCostNet * extraCostVatRate / 100);
  const extraCostGross = booking.payment.extraCostAmount != null
    ? roundInvoiceMoney(Number(booking.payment.extraCostAmount) * customerExtraCostScale) * sign
    : extraCostNet + extraCostVat;
  // Milestone discounts are summed from their individual settled snapshots;
  // every other booking renders the stored discount as-is.
  const discount = basis.discount;
  const serviceLoyaltyDiscount = Math.max(0, Number(discount?.loyaltyAmount) || 0);
  // Manual invoice overrides replace the lines wholesale and never render
  // discount lines, so their lines must not be grossed up.
  const customerServiceDiscountTotal = manualLines?.length ? 0 : roundInvoiceMoney(
    serviceLoyaltyDiscount
    + (Number(discount?.repeatBuyerAmount) || 0)
    + (Number(discount?.pointsDiscountAmount) || 0)
    + (Number(discount?.codeDiscountAmount) || 0)
    + (Number(discount?.referralDiscountAmount) || 0),
  );
  const customerLoyaltyDiscountTotal = roundInvoiceMoney(serviceLoyaltyDiscount + extraCostLoyaltyDiscount);
  // The supplier bears the repeat-buyer discount they configured, exactly as
  // the payout does (FT3.2 #25a round 3b: in full). The self-bill shows the
  // full service price and the deducted discount as its own row; the discount
  // is deducted once, through the totals below, never folded into the line.
  const supplierRepeatDiscount = manualLines?.length || exactCredit
    ? 0
    : resolveSupplierRepeatBuyerDiscount({
        repeatBuyerAmount: discount?.repeatBuyerAmount,
        fullSupplierNet: calculateSupplierInvoiceNet({
          quoteAmount: currentQuote?.totalAmount ?? booking.quote?.amount,
          checkoutSnapshot: booking.checkoutSnapshot,
          selectedExtraOptions: booking.selectedExtraOptions,
          quoteIncludesSelectedOptions: quoteAmountIncludesSelectedExtras(booking as any),
        }),
        recordedSupplierNet: basis.milestoneActive ? null : basis.supplierServiceNet,
      });
  const discounts: { label: string; amount: number }[] = manualLines?.length ? [] : selfBilling
    ? [] // Filled once the supplier service line is known (see below).
    : [
        customerLoyaltyDiscountTotal > 0 ? { label: "Loyalty discount", amount: customerLoyaltyDiscountTotal * sign } : undefined,
        discount?.repeatBuyerAmount ? { label: "Repeat buyer discount", amount: discount.repeatBuyerAmount * sign } : undefined,
        discount?.referralDiscountAmount ? { label: "Referral discount", amount: discount.referralDiscountAmount * sign } : undefined,
        discount?.pointsDiscountAmount ? { label: "Points discount", amount: discount.pointsDiscountAmount * sign } : undefined,
        discount?.codeDiscountAmount ? { label: `Discount code${discount.codeLabel ? ` (${discount.codeLabel})` : ""}`, amount: discount.codeDiscountAmount * sign } : undefined,
      ].filter(Boolean) as { label: string; amount: number }[];

  const issuer = {
    name: settings.companyAddress?.name || "Fixtract",
    vatNumber: settings.companyVatNumber,
    street: settings.companyAddress?.street,
    city: settings.companyAddress?.city,
    postalCode: settings.companyAddress?.postalCode,
    country: settings.companyAddress?.country,
  };

  const supplierCountry = parseVatCountryCode(
    professional.businessInfo?.country || (professional as any)?.location?.country,
  );
  const supplierVatCountry = parseVatCountryCode(issuer.country);
  const professionalVatAnswers = ((booking.project as any)?.vatProfessionalAnswers || []).reduce(
    (acc: Record<string, unknown>, answer: { fieldName?: string; value?: unknown }) => {
      if (answer?.fieldName) acc[String(answer.fieldName)] = answer.value;
      return acc;
    },
    {},
  );
  const customerVatAnswers = (booking.vatDecision?.answers || []).reduce(
    (acc: Record<string, unknown>, answer: { fieldName?: string; value?: unknown }) => {
      if (answer?.fieldName) acc[String(answer.fieldName)] = answer.value;
      return acc;
    },
    {},
  );
  // Self-bill VAT must follow the same configured rate as the customer leg
  // (e.g. 6% reduced for eligible renovations), not the bare country standard.
  // Reuse the decision cached by loadBookingForInvoice so the PDF and UBL agree.
  const supplierVatDecision = (booking as any).__supplierVatDecision
    || await resolveSupplierInvoiceVatDecision({
      serviceConfigurationId: (booking.project as any)?.serviceConfigurationId || booking.serviceConfigurationId,
      category: (booking.project as any)?.category,
      service: (booking.project as any)?.service,
      areaOfWork: (booking.project as any)?.areaOfWork,
      supplierCountry,
      buyerCountry: supplierVatCountry,
      supplierVatNumber: (professional as any)?.businessInfo?.vatNumber || professional.vatNumber,
      buyerVatNumber: issuer.vatNumber,
      buyerVatVerified: true,
      bookingCountry: booking.vatDecision?.country || (booking as any)?.location?.country,
      propertyNature: booking.vatDecision?.propertyNature,
      exemptFromBelgianReverseCharge: booking.vatDecision?.exemptFromBelgianReverseCharge,
      answers: customerVatAnswers,
      professionalAnswers: professionalVatAnswers,
    });
  // Cache so the UBL builder (which resolves the supplier VAT synchronously)
  // uses the exact same decision as the PDF.
  (booking as any).__supplierVatDecision = supplierVatDecision;
  const supplierReverseCharge = manualLines?.length && selfBilling
    ? Boolean(booking.payment.reverseCharge)
    : Boolean(supplierVatDecision.reverseCharge);
  const supplierVatRate = manualLines?.length && selfBilling
    ? (supplierReverseCharge ? 0 : Number(booking.payment.vatRate ?? 0))
    : (supplierReverseCharge ? 0 : supplierVatDecision.appliedRate);
  if (selfBilling && basis.milestoneActive && basis.supplierServiceNet == null) {
    throw new Error("Cannot invoice milestone supplier amounts without recorded professional payouts.");
  }
  const supplierServiceNet = basis.supplierServiceNet ?? calculateSupplierInvoiceNet({
    quoteAmount: currentQuote?.totalAmount ?? booking.quote?.amount,
    checkoutSnapshot: booking.checkoutSnapshot,
    selectedExtraOptions: booking.selectedExtraOptions,
    repeatBuyerDiscount: supplierRepeatDiscount,
    quoteIncludesSelectedOptions: quoteAmountIncludesSelectedExtras(booking as any),
  });
  const supplierOptionTotal = (booking.selectedExtraOptions || []).reduce(
    (sum, option) => sum + (Number(option.bookedPrice) || 0),
    0
  );
  // Same rounding as the UBL builder, so both show the same discount cents.
  const supplierRepeatDiscountShown = scaledSupplierRepeatBuyerDiscount(
    supplierServiceNet - supplierOptionTotal,
    supplierRepeatDiscount,
    basis.supplierScale,
  );
  const serviceLabel =
    booking.rfqData?.serviceType || currentQuote?.description || booking.quote?.description || "Property service";
  const unitQuantity = booking.checkoutSnapshot?.pricingType === "unit"
    ? Number(booking.checkoutSnapshot.quantity)
    : undefined;
  const unitPrice = booking.checkoutSnapshot?.pricingType === "unit"
    ? Number(booking.checkoutSnapshot.unitAmount)
    : undefined;
  const hasUnits = typeof unitQuantity === "number" && Number.isFinite(unitQuantity) && unitQuantity > 0;
  const hasUnitPrice = typeof unitPrice === "number" && Number.isFinite(unitPrice) && unitPrice >= 0;
  const supplierOptionLines = (booking.selectedExtraOptions || []).map((option) => {
    const projectOption = (booking as any).project?.extraOptions?.find(
      (entry: any, index: number) =>
        String(entry?._id || index) === String(option.extraOptionId) ||
        String(index) === String(option.extraOptionId)
    );
    return {
      description: `Option: ${projectOption?.name || option.name || option.extraOptionId || "Extra option"}`,
      amount: (Number(option.bookedPrice) || 0) * basis.supplierScale * sign,
      vatRate: supplierVatRate,
    };
  });
  const supplierExtraCostLines = (booking.extraCosts || []).map((cost) => {
    const supplierCostUnit = tryNormalizeInvoiceUnit((cost as any).unit) || checkoutUnit;
    const quantity = getExtraCostQuantity(cost);
    const line = {
      description: `Extra cost: ${cost.name}${cost.justification ? ` - ${cost.justification}` : ""}`,
      amount: (Number(cost.amount) || 0) * resolvedExtraCostScale * basis.supplierScale * sign,
      vatRate: supplierVatRate,
      quantity,
      unitPrice: Number.isFinite(Number(cost.unitPrice))
        ? Number(cost.unitPrice) * (resolvedExtraCostScale !== 1 ? resolvedExtraCostScale : 1)
        : undefined,
      ...(quantity != null && supplierCostUnit ? { unit: supplierCostUnit } : {}),
    };
    return Math.abs(line.amount) >= 0.005 ? line : undefined;
  }).filter((line): line is NonNullable<typeof line> => Boolean(line));
  const supplierLines = manualLines?.length
    ? manualLines.map((line) => ({
        description: line.description,
        amount: line.amount * sign,
        vatRate: line.vatRate,
        quantity: line.quantity,
        unitPrice: line.unitPrice,
        unit: line.unit,
      }))
    : [
        {
          description: serviceLabel,
          amount: ((supplierServiceNet - supplierOptionTotal) * basis.supplierScale + supplierRepeatDiscountShown) * sign,
          vatRate: supplierVatRate,
          quantity: hasUnits ? unitQuantity : undefined,
          unitPrice: hasUnitPrice ? unitPrice : undefined,
          ...(hasUnits && checkoutUnit ? { unit: checkoutUnit } : {}),
        },
        ...supplierOptionLines,
        ...supplierExtraCostLines,
      ];
  if (selfBilling && supplierRepeatDiscountShown > 0) {
    discounts.push({ label: "Repeat buyer discount", amount: supplierRepeatDiscountShown * sign });
  }
  // Point 5 round 5: a partial refund comes out of the professional's share:
  // the self-bill keeps the professional's price and deducts the refund
  // (375 - 250 = 125); Fixtract keeps its commission.
  const supplierRefundNet = !manualLines?.length && !exactCredit && basis.refund
    ? roundInvoiceMoney(basis.refund.supplierNet)
    : 0;
  const supplierTotals = calculateInvoiceSideTotals({
    lines: [
      ...supplierLines,
      ...(supplierRepeatDiscountShown > 0 && !manualLines?.length
        ? [{ description: "Repeat buyer discount", amount: -supplierRepeatDiscountShown * sign, vatRate: supplierVatRate }]
        : []),
      ...(supplierRefundNet > 0
        ? [{ description: "Refund", amount: -supplierRefundNet * sign, vatRate: supplierVatRate }]
        : []),
    ],
    reverseCharge: supplierReverseCharge,
    vatRate: supplierVatRate,
    vatLabel: supplierVatDecision.vatLabel,
  });
  // The service base already reflects the full milestone scope and any
  // partial refund (see normalizeInvoiceBasis); extra costs are added on top.
  // Exact partial-refund credits bypass all of that: the override carries the
  // credit totals verbatim.
  const exactPayment = exactCredit && manualOverride ? manualOverride.payment : undefined;
  const exactNet = Number(exactPayment?.netAmount) || 0;
  const exactVat = Number(exactPayment?.vatAmount) || 0;
  const exactTotal = Number(exactPayment?.totalWithVat) || 0;
  const customerInvoiceNet = exactCredit ? exactNet * sign : basis.serviceNet * sign + extraCostNet;
  const customerInvoiceVat = exactCredit ? exactVat * sign : basis.serviceVat * sign + extraCostVat;
  const customerInvoiceTotal = exactCredit ? exactTotal * sign : basis.serviceTotal * sign + extraCostGross;
  const supplierNet = supplierTotals.netAmount;
  const billToCustomer = selfBilling
    ? {
        name: issuer.name,
        email: "",
        businessName: issuer.name,
        address: issuer.street,
        city: [issuer.postalCode, issuer.city].filter(Boolean).join(" "),
        country: issuer.country,
        vatNumber: issuer.vatNumber,
      }
    : {
        name: customer.name,
        email: customer.email,
        businessName: customer.customerType === "business" ? customer.businessName : undefined,
        address: customer.companyAddress?.address || customer.location?.address,
        postalCode: customer.companyAddress?.postalCode || customer.location?.postalCode,
        city: customer.companyAddress?.city || customer.location?.city,
        country: customer.companyAddress?.country || customer.location?.country,
        vatNumber: customer.vatNumber,
      };
  const serviceAddress = formatInvoiceServiceAddress(booking);

  const invoiceData: InvoiceData = {
    invoiceNumber,
    invoiceDate,
    bookingNumber: booking.bookingNumber || booking._id.toString(),
    documentType: options?.creditNote ? "credit_note" : "invoice",
    relatedInvoiceNumber: options?.relatedInvoiceNumber,

    customer: billToCustomer,

    professional: {
      name: professional.name,
      companyName: professional.businessInfo?.companyName,
      address: professional.businessInfo?.address,
      postalCode: professional.businessInfo?.postalCode,
      city: professional.businessInfo?.city,
      country: professional.businessInfo?.country,
      vatNumber: professional.vatNumber,
    },

    payment: {
      netAmount: selfBilling ? supplierNet : customerInvoiceNet,
      vatAmount: selfBilling ? supplierTotals.vatAmount : customerInvoiceVat,
      vatRate: selfBilling ? supplierTotals.vatRate : (reverseCharge ? 0 : booking.payment.vatRate ?? 0),
      totalWithVat: selfBilling
        ? supplierTotals.totalWithVat
        : customerInvoiceTotal,
      currency: booking.payment.currency || "EUR",
      reverseCharge: selfBilling ? supplierTotals.reverseCharge : reverseCharge,
      vatLabel: selfBilling ? supplierTotals.vatLabel : booking.payment.vatLabel,
    },

    serviceDescription:
      [
        booking.project?.title ? `Project: ${booking.project.title}` : undefined,
        selectedSubproject?.title || selectedSubproject?.name
          ? `Package: ${selectedSubproject.title || selectedSubproject.name}`
          : undefined,
        selectedSubproject?.description ? `Package details: ${selectedSubproject.description}` : undefined,
        booking.rfqData?.serviceType ? `Service: ${booking.rfqData.serviceType}` : undefined,
        serviceAddress ? `Service address: ${serviceAddress}` : undefined,
        currentQuote?.scope ? `Scope: ${currentQuote.scope}` : undefined,
        manualOverride?.serviceDescription || currentQuote?.description || booking.quote?.description || booking.rfqData?.description || "Property service",
        (selectedSubproject?.materialsIncluded && selectedSubproject.materials?.length
          ? selectedSubproject.materials
          : currentQuote?.materials || []).length
          ? `Included materials:\n${(selectedSubproject?.materialsIncluded && selectedSubproject.materials?.length
            ? selectedSubproject.materials
            : currentQuote?.materials || []).map((material) =>
              `- ${material.name}${material.quantity != null ? ` (${material.quantity}${material.unit ? ` ${material.unit}` : ""})` : ""}${material.description ? `: ${material.description}` : ""}`
            ).join("\n")}`
          : undefined,
        booking.vatDecision?.answers?.length
          ? `Customer VAT answers:\n${booking.vatDecision.answers.map((answer) => formatVatAnswerWithUnit(answer.fieldName, (answer as any).value, (booking as any).__vatQuestionConfig)).join("\n")}`
          : undefined,
      ].filter(Boolean).join("\n"),

    lineItems: selfBilling
      ? supplierLines
      : exactCredit
        // Exact partial-refund credits render the override lines verbatim:
        // no rescaling, no plug or adjustment lines.
        ? quoteLines.map((line) => ({ ...line }))
        : (() => {
          // Point 5 round 5: the lines show the service before the refund;
          // the refund follows as its own line, so all lines add up to the total.
          const customerServiceNet = basis.preRefundServiceNet * sign;
          const quoteSourceTotal = quoteLines.reduce((sum, line) => sum + Math.abs(Number(line.amount) || 0), 0);
          const sourceIsCustomerNet = Math.abs(quoteSourceTotal - Math.abs(customerServiceNet)) < 0.02;
          const customerScale = sourceIsCustomerNet || supplierServiceNet <= 0
            ? 1
            : Math.abs(customerServiceNet) / Math.max(0.01, supplierServiceNet);
          const scaledQuoteLines = quoteLines.map((line) => ({
            ...line,
            amount: line.amount * customerScale,
            unitPrice: line.unitPrice != null ? line.unitPrice * customerScale : undefined,
          }));
          // A VAT breakdown already represents the full customer-facing
          // service net. In that case its pricing lines include the selected
          // options and must not be appended a second time.
          // Show the pre-discount service price and let the discount lines
          // carry the reduction, so the printed total is the sum of all lines.
          const displayTarget = roundInvoiceMoney(customerServiceNet + sign * customerServiceDiscountTotal);
          // Without source lines, options scale by the commission only (full
          // customer price over full supplier price). The supplier net is
          // after the professional's repeat-buyer share but carries no
          // loyalty discount, so the discounted ratio scaled the options down
          // once loyalty applied (F1-1: 141.67 / 808.33 instead of 150 / 800).
          const fullSupplierServiceNet = supplierServiceNet + supplierRepeatDiscount;
          const optionScale = scaledQuoteLines.length === 0 && !sourceIsCustomerNet && fullSupplierServiceNet > 0
            ? Math.abs(displayTarget) / fullSupplierServiceNet
            : customerScale;
          const scaledOptionLines = sourceIsCustomerNet
            ? []
            : optionLines.map((line) => ({
                ...line,
                amount: line.amount * optionScale,
              }));
          // Without source lines the service line is the remainder of the
          // full (pre-discount) price after the options. Taking it from the
          // discounted net and grossing every line up afterwards would shift
          // part of the discount onto the options (FT3-25a: 783.33 + 166.67
          // instead of 800 + 150).
          const fallbackServiceLine = scaledQuoteLines.length === 0;
          const serviceLines = !fallbackServiceLine
            ? scaledQuoteLines
            : [{
                description: serviceLabel,
                amount: Math.max(
                  0,
                  Math.abs(displayTarget) - scaledOptionLines.reduce((sum, line) => sum + Math.abs(line.amount), 0),
                ) * (sign < 0 ? -1 : 1),
                vatRate: reverseCharge ? 0 : booking.payment.vatRate ?? 0,
                quantity: hasUnits ? unitQuantity : undefined,
                unitPrice: hasUnitPrice ? unitPrice * optionScale : undefined,
                ...(hasUnits && checkoutUnit ? { unit: checkoutUnit } : {}),
              }];
          const serviceLinesWithOptions = [...serviceLines, ...scaledOptionLines];
          const serviceLineTotal = serviceLinesWithOptions.reduce((sum, line) => sum + Number(line.amount || 0), 0);
          const adjustmentTarget = fallbackServiceLine ? displayTarget : customerServiceNet;
          const adjustment = Math.round((adjustmentTarget - serviceLineTotal) * 100) / 100;
          if (Math.abs(adjustment) >= 0.01) {
            serviceLinesWithOptions.push({
              description: adjustment > 0 ? "Platform commission" : "Payment discount adjustment",
              amount: adjustment,
              vatRate: reverseCharge ? 0 : booking.payment.vatRate ?? 0,
            });
          }
          return [...scaleLineItemsToTotal(serviceLinesWithOptions, displayTarget), ...extraCostLines];
        })(),
    discounts,
    actualStartDate: booking.actualStartDate,
    actualEndDate: booking.actualEndDate,
    timeZone: resolveBookingEmailTimeZone(booking as any, booking.professional as any),
    selfBilling,
    issuer,

    vatExplanation: getVATExplanation(
      {
        vatRate: selfBilling ? supplierTotals.vatRate : (reverseCharge ? 0 : booking.payment.vatRate ?? 0),
        vatAmount: selfBilling
          ? supplierTotals.vatAmount
          : exactCredit
            ? exactVat
            : (reverseCharge ? 0 : basis.serviceVat) + extraCostVat,
        total: selfBilling ? supplierTotals.totalWithVat : customerInvoiceTotal,
        reverseCharge: selfBilling ? supplierTotals.reverseCharge : reverseCharge,
      },
      selfBilling ? supplierVatCountry : customerCountry
    ),
    // The credit note itself documents the refund; it carries no refund block.
    refund: !exactCredit && basis.refund
      ? {
          date: basis.refund.date,
          // The lines are net amounts: the refund line deducts its net and the
          // VAT line carries the VAT on the remaining (post-refund) amount.
          amount: selfBilling ? supplierRefundNet : roundInvoiceMoney(basis.refund.net),
          reason: basis.refund.reason,
          description: basis.refund.description,
        }
      : undefined,
  };

  // Same rule as the Peppol UBL: settled is fully paid; a paid checkout with
  // extra costs still open is partly paid. Corrections and credit notes
  // carry no payment state.
  if (!options?.creditNote && !manualLines?.length) {
    const total = roundInvoiceMoney(invoiceData.payment.totalWithVat);
    const { paidAmount } = getInvoicePayment(booking, selfBilling ? "supplier" : "customer", total);
    if (paidAmount > 0) {
      invoiceData.settlement = { paidAmount, dueAmount: roundInvoiceMoney(total - paidAmount) };
    }
  }

  const pdfBuffer = await generateInvoicePDF(invoiceData);

  return {
    invoiceNumber,
    pdfBuffer,
  };
}
