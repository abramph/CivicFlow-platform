/** PTA-H Finance Lite — typed error for budget/reimbursement operations,
 * mapped to HTTP by withApiErrorHandling (same pattern as
 * GovernanceDocumentError / MeetingOperationError). `code` lets a form react
 * to one particular refusal, such as an overpayment it can confirm. */
export class FinanceError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status = 400, code?: string) {
    super(message);
    this.name = "FinanceError";
    this.status = status;
    this.code = code;
  }
}
