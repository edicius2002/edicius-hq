export class PageModuleError extends Error {
  constructor(cause: unknown) {
    super('Could not load the page module.', { cause });
  }
}

export function canReloadPage(error: unknown): boolean {
  return (
    error instanceof PageModuleError ||
    (error instanceof TypeError &&
      /cannot read (?:properties|property) of (?:null|undefined)|(?:null|undefined) is not an object|\bis (?:null|undefined)\b/i.test(
        error.message,
      ))
  );
}
