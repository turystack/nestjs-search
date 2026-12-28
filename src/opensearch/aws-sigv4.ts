import { createHash, createHmac, type Hash, type Hmac } from 'node:crypto'

import type { EngineRequest, RequestSigner } from '@/engine/engine.transport.js'

/** AWS credentials, as the SDK's providers resolve them. */
export type AwsCredentials = {
	accessKeyId: string
	secretAccessKey: string
	sessionToken?: string
}

export type AwsSigV4Options = {
	/**
	 * Static credentials or a provider (`fromNodeProviderChain()` from
	 * `@aws-sdk/credential-providers`), called on every request so rotated
	 * credentials are picked up.
	 */
	credentials: AwsCredentials | (() => Promise<AwsCredentials>)
	region: string
	/** `es` for a managed domain (the default), `aoss` for Serverless. */
	service?: 'aoss' | 'es'
	/** The signing clock; tests pin it. */
	signingDate?: () => Date
}

type Bytes = ArrayBuffer | ArrayBufferView | string

function toBuffer(data: Bytes): Buffer {
	if (typeof data === 'string') {
		return Buffer.from(data, 'utf8')
	}

	const isView = ArrayBuffer.isView(data)

	return isView
		? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
		: Buffer.from(data)
}

/**
 * SHA-256 and HMAC-SHA-256 over `node:crypto`, in the shape
 * `@smithy/signature-v4` takes — so signing needs no `@aws-crypto` package.
 */
export class NodeSha256 {
	private _hash: Hash | Hmac

	constructor(private readonly secret?: Bytes) {
		this._hash = this._create()
	}

	update(data: Bytes): void {
		this._hash.update(toBuffer(data))
	}

	async digest(): Promise<Uint8Array> {
		return new Uint8Array(this._hash.digest())
	}

	reset(): void {
		this._hash = this._create()
	}

	private _create(): Hash | Hmac {
		return this.secret === undefined
			? createHash('sha256')
			: createHmac('sha256', toBuffer(this.secret))
	}
}

/**
 * Signs every request with AWS Signature V4, for an Amazon OpenSearch
 * Service domain (`service: 'es'`) or OpenSearch Serverless (`'aoss'`).
 * Imports `@smithy/signature-v4` on first use, so only an app that signs
 * installs it.
 */
export function awsSigV4Signer(options: AwsSigV4Options): RequestSigner {
	let signer: Promise<{
		sign: (
			request: unknown,
			options?: {
				signingDate?: Date
			},
		) => Promise<{
			headers: Record<string, string>
		}>
	}>

	const load = () => {
		signer ??= import('@smithy/signature-v4').then(
			({ SignatureV4 }) =>
				new SignatureV4({
					credentials:
						typeof options.credentials === 'function'
							? options.credentials
							: async () => options.credentials as AwsCredentials,
					region: options.region,
					service: options.service ?? 'es',
					sha256: NodeSha256,
				}) as never,
		)

		return signer
	}

	return async (request: EngineRequest): Promise<EngineRequest> => {
		const url = new URL(request.url)
		const query: Record<string, string> = {}

		for (const [key, value] of url.searchParams) {
			query[key] = value
		}

		const signed = await (await load()).sign(
			{
				body: request.body,
				headers: {
					...request.headers,
					host: url.host,
				},
				hostname: url.hostname,
				method: request.method,
				path: url.pathname,
				protocol: url.protocol,
				query,
				...(url.port
					? {
							port: Number(url.port),
						}
					: {}),
			},
			{
				signingDate: options.signingDate?.(),
			},
		)

		return {
			...request,
			headers: signed.headers,
		}
	}
}
