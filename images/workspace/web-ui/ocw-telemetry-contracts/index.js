// Our own code, written from its MIT caller: apps/app models-task-analytics.ts at v0.18.82. Refusing every input keeps that analytics off.
const refuse = { safeParse: () => ({ success: false }) };
export const modelsAnalyticsEventSchema = refuse;
export const modelsAnalyticsSettingsSchema = refuse;
