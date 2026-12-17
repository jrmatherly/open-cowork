/** A Drive file name fit for a message: one line, no double quote, not endless. */
const shown = (name: string) =>
  `'${name.replace(/["\p{Cc}\u2028\u2029]+/gu, " ").slice(0, 200)}'`;

/**
 * Every refusal of the Google routes. The model sees only this text, and the
 * desktop labels a failure by words in it, so it names no status and uses none
 * of the words `copy.test.ts` lists (F4).
 */
export const COPY = {
  invalidToken:
    "The organization connection on this desktop has ended. Reconnect the organization in OpenWork, then ask again. Nothing was moved or changed.",
  desktopOnly:
    "Drive and Gmail transfers through the organization work only from the OpenWork desktop app. Nothing was moved or changed.",
  googleUnavailable:
    "Google Drive and Gmail are not enabled for this organization. Nothing was moved or changed, so this needs no retry.",
  notPermitted: (what: string) =>
    `Your organization's tool policy does not allow ${what} for your account. Nothing was moved or changed, so this needs no retry.`,
  connection:
    "Only your own Google connection (google-workspace) can be used here. Nothing was moved or changed.",
  notConnected: (connections: string) =>
    `Connect your Google account at ${connections}, then ask again. Nothing was moved or changed.`,
  reconnect: (connections: string) =>
    `Your Google connection needs to be renewed. Reconnect Google at ${connections}, then ask again. Nothing was moved or changed.`,
  scopeMissing: (connections: string) =>
    `Replacing an existing Drive file needs full Drive access, which your Google connection does not have yet. Reconnect Google at ${connections}, then push again. Nothing was uploaded or changed.`,
  unavailable:
    "Google could not be reached just now. Nothing was moved or changed; try again in a minute.",
  notFound:
    "Drive has no file with that id that your account can open. Nothing was moved or changed.",
  trashed:
    "This Drive file is in the trash. Restore it in Drive, then ask again. Nothing was moved or changed.",
  driveRefused:
    "Drive refused this for your account; the owner may restrict downloading or editing this file. Nothing was moved or changed.",
  gmailRefused:
    "Gmail refused this for your account; your Google administrator may restrict it. No draft was created.",
  googleRefused:
    "Google did not accept this request. Check the recipients, the folder or the file, then ask again. Nothing was moved or changed.",
  storageFull: "Your Google Drive storage is full. Nothing was uploaded.",
  threadNotFound:
    "Gmail has no conversation with that id in your mailbox. No draft was created.",
  busy: "Another draft with Drive files is being built. Try again in a minute. No draft was created.",
  conflict:
    "The Drive file changed since it was pulled. Pull it again, then save. Nothing was uploaded.",
  exportTooLarge:
    "Google exports Docs, Sheets and Slides only up to 10 MB. Pull it in another format, or read part of it with the google-drive tools. Nothing was saved.",
  tooLargePull:
    "Pulls through the organization support files up to 250 MiB. Nothing was saved.",
  notDownloadable:
    "This Drive item is a folder, a shortcut or a Google file type that cannot be downloaded. Nothing was saved.",
  formats: (list: string) =>
    `This file can be pulled as ${list}. Nothing was saved.`,
  noConversion:
    "Only Google Docs, Sheets, Slides and Drawings files can be converted; omit format to pull this file as it is.",
  nativeReplace:
    "Google Docs, Sheets and Slides files cannot be replaced by an uploaded file. Push with mode copy instead. Nothing was uploaded.",
  tooLargeUpload:
    "Drive uploads and Gmail attachments sent through the organization are limited to 4 MiB per request. Nothing was uploaded.",
  uploadUnconfirmed:
    "Drive did not confirm the upload. Check Drive before trying again.",
  draftUnconfirmed:
    "Gmail did not confirm the draft. Check your Gmail drafts before trying again.",
  invalidPayload: (fields: string) =>
    `The request is not valid: ${fields}. Nothing was moved or changed.`,
  attachment: (name: string, why: string) =>
    `No draft was created, because ${shown(name)} could not be attached. ${why}`,
  attachmentsTooLarge:
    "The attachments of one draft are limited to 25 MiB in all.",
  fileIncomplete:
    "Drive did not give the whole file, or the file changed while it was read. Try again in a minute.",
  draftCreated: (id: string, files: { name: string; size: number }[]) =>
    `Created the Gmail draft ${id} with ${files.map((f) => `${shown(f.name)} (${f.size} bytes)`).join(", ")} attached. It has not been sent.`,
};
