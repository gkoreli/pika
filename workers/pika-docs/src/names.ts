import { sha256Hex } from "@pika/documents";

const hashOf = (uid: string) => sha256Hex(new TextEncoder().encode(uid));

export const isDocumentId = (id: string) => /^doc_[A-Za-z0-9_-]{22}$/.test(id);
export const isAssetId = (id: string) => /^[0-9a-f]{64}$/.test(id);
/** The tenant is part of every name, so an id of somebody else leads to an empty object, never to their document. */
export const documentName = async (uid: string, id: string) => `v1:${await hashOf(uid)}:${id}`;
export const libraryName = async (uid: string) => `v1:${await hashOf(uid)}`;
export const assetPrefix = async (uid: string, id: string) => `documents/${await hashOf(uid)}/${id}/`;
