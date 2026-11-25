import {parse as parseContentType} from 'content-type';

import type {TrackerResponse} from './exKitRequest';

export function decodeTrackerResponse(
  response: Pick<Response, 'headers' | 'status' | 'statusText' | 'url'>,
  arrayBuffer: ArrayBuffer,
  charset?: string,
): TrackerResponse {
  const decoder = new TextDecoder(charset || responseCharset(response.headers) || 'utf-8');
  return {
    url: response.url,
    statusCode: response.status,
    statusText: response.statusText,
    body: decoder.decode(arrayBuffer),
    headers: Object.fromEntries(response.headers),
  };
}

function responseCharset(headers: Headers) {
  const contentType = headers.get('Content-Type');
  if (!contentType) return;
  try {
    return parseContentType(contentType).parameters.charset;
  } catch (error) {
    console.warn('Invalid tracker Content-Type', error);
  }
}
