import axios from "axios";
import { NAME, VERSION } from "./meta.js";

/**
 * Creates an HTTP client for one Bunny API host.
 *
 * Bunny takes its key in a custom `AccessKey` header. HTTP libraries drop
 * `Authorization` when a redirect leaves the original host, but they cannot know
 * that a custom header is a credential unless they are told: `sensitiveHeaders`
 * tells them. Every client that carries a key must be created here.
 *
 * @param {string} baseURL
 * @param {string} accessKey
 * @param {{accept?: string, timeout?: number, maxContentLength?: number}} [options]
 */
export function createBunnyClient(baseURL, accessKey, options = {}) {
  const { accept = "application/json", ...config } = options;
  return axios.create({
    baseURL,
    timeout: 15_000,
    maxContentLength: 5 * 1024 * 1024,
    ...config,
    headers: { "User-Agent": `${NAME}/${VERSION}`, "AccessKey": accessKey, "Accept": accept },
    sensitiveHeaders: ["AccessKey"],
  });
}
