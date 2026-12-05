import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectsCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { randomUUID } from 'crypto';

const forcePathStyle = process.env.S3_FORCE_PATH_STYLE === 'true';

// Lazy initialization to avoid crash on boot if S3 config is invalid
let s3Client: S3Client | null = null;

function getS3Client(): S3Client {
  if (!s3Client) {
    const endpoint = process.env.S3_ENDPOINT;
    const region = process.env.S3_REGION || 'auto';
    const accessKey = process.env.S3_ACCESS_KEY_ID || process.env.S3_ACCESS_KEY;
    const secretKey =
      process.env.S3_SECRET_ACCESS_KEY || process.env.S3_SECRET_KEY;

    console.log('Initializing S3 client:', {
      endpoint: endpoint?.substring(0, 30) + '...',
      region,
      hasAccessKey: !!accessKey,
      hasSecretKey: !!secretKey,
    });

    if (!endpoint || !accessKey || !secretKey) {
      console.warn('S3 configuration incomplete - file upload will fail');
    }

    s3Client = new S3Client({
      region,
      endpoint,
      forcePathStyle,
      credentials: {
        accessKeyId: accessKey || '',
        secretAccessKey: secretKey || '',
      },
    });
  }
  return s3Client;
}

/** Only PDFs are accepted, so the stored type is fixed rather than taken from the client. */
export async function putCvObject(fileBuffer: Buffer) {
  const key = `cvs/${new Date().toISOString().slice(0, 10)}/${randomUUID()}`;
  await getS3Client().send(
    new PutObjectCommand({
      Bucket: process.env.S3_BUCKET!,
      Key: key,
      Body: fileBuffer,
      ContentType: 'application/pdf',
    }),
  );
  return key;
}

/** Removes CV files whose database rows were deleted, so candidate data does not linger in storage. */
export async function deleteCvObjects(keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += 1000) {
    const batch = keys.slice(i, i + 1000);
    const res = await getS3Client().send(
      new DeleteObjectsCommand({
        Bucket: process.env.S3_BUCKET!,
        Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
      }),
    );
    if (res.Errors?.length) {
      throw new Error(`Failed to delete ${res.Errors.length} CV file(s)`);
    }
  }
}

export async function getObjectBuffer(key: string): Promise<Buffer> {
  try {
    const response = await getS3Client().send(
      new GetObjectCommand({
        Bucket: process.env.S3_BUCKET!,
        Key: key,
      }),
    );

    if (!response.Body) {
      throw new Error('S3 object body is empty');
    }

    const chunks: Uint8Array[] = [];
    for await (const chunk of response.Body as any) {
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } catch (err) {
    throw new Error(
      `S3 download failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Generate a presigned URL for downloading a CV from S3
 * @param key S3 object key
 * @param expiresIn URL expiration in seconds (default: 1 hour)
 * @returns Presigned download URL
 */
export async function getPresignedDownloadUrl(
  key: string,
  expiresIn: number = 300,
  disposition: 'inline' | 'attachment' = 'inline',
): Promise<string> {
  try {
    const command = new GetObjectCommand({
      Bucket: process.env.S3_BUCKET!,
      Key: key,
      // Served as a PDF whatever was stored, so a file can never render as HTML.
      ResponseContentType: 'application/pdf',
      ResponseContentDisposition: `${disposition}; filename="cv.pdf"`,
    });

    const url = await getSignedUrl(getS3Client(), command, { expiresIn });
    return url;
  } catch (err) {
    throw new Error(
      `Failed to generate presigned URL: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
