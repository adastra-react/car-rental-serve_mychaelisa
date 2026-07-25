import fs from 'fs';
import path from 'path';
import type { Request } from 'express';
import { v2 as cloudinary } from 'cloudinary';
import multer from 'multer';
import type { UploadApiOptions, UploadApiResponse } from 'cloudinary';

export function configureCloudinary(cloudName: string | undefined, apiKey: string | undefined, apiSecret: string | undefined) {
  if (!cloudName || !apiKey || !apiSecret) {
    throw new Error('Cloudinary configuration variables are required');
  }
  cloudinary.config({
    cloud_name: cloudName,
    api_key: apiKey,
    api_secret: apiSecret,
  });
}

const uploadsDir = path.join(process.cwd(), 'uploads');

function ensureUploadsDir() {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

function isPdfFile(file: any) {
  const extension = String(file?.originalname || '')
    .split('.')
    .pop()
    ?.toLowerCase();

  return extension === 'pdf' || file?.mimetype === 'application/pdf';
}

function getCloudinaryUploadOptions(file: any): UploadApiOptions {
  const isPdf = isPdfFile(file);

  return {
    folder: 'car-rental',
    resource_type: isPdf ? 'raw' : 'image',
    format: isPdf ? 'pdf' : undefined,
    allowed_formats: ['jpg', 'jpeg', 'png', 'webp', 'pdf'],
  };
}

function getCloudinaryStorage() {
  return multer.memoryStorage();
}

function getLocalUploadStorage() {
  return multer.diskStorage({
    destination: (_req, _file, callback) => {
      ensureUploadsDir();
      callback(null, uploadsDir);
    },
    filename: (_req, file, callback) => {
      const extension = path.extname(file.originalname || '').toLowerCase();
      const suffix = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
      callback(null, `${suffix}${extension}`);
    },
  });
}

export function shouldUseCloudinary() {
  return process.env.USE_CLOUDINARY !== 'false'
    && Boolean(
      process.env.CLOUDINARY_CLOUD_NAME
      && process.env.CLOUDINARY_API_KEY
      && process.env.CLOUDINARY_API_SECRET,
    );
}

export function getUploadStorage() {
  return shouldUseCloudinary() ? getCloudinaryStorage() : getLocalUploadStorage();
}

export function getStoredFileData(file: any, req: Request) {
  if (file?.path || file?.secure_url || file?.url) {
    return {
      url: file.path || file.secure_url || file.url,
      public_id: file.filename || file.public_id,
    };
  }

  if (file?.filename) {
    return {
      url: `${req.protocol}://${req.get('host')}/uploads/${file.filename}`,
      public_id: file.filename,
    };
  }

  return {
    url: undefined,
    public_id: undefined,
  };
}

function uploadBufferToCloudinary(buffer: Buffer, options: UploadApiOptions) {
  return new Promise<UploadApiResponse>((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(options, (error, result) => {
      if (error) {
        reject(error);
        return;
      }

      if (!result) {
        reject(new Error('Cloudinary upload did not return a result'));
        return;
      }

      resolve(result);
    });

    stream.end(buffer);
  });
}

function uploadFilePathToCloudinary(filePath: string, options: UploadApiOptions) {
  return cloudinary.uploader.upload(filePath, options);
}

export async function storeUploadedFile(file: any, req: Request) {
  if (shouldUseCloudinary()) {
    if (file?.buffer && Buffer.isBuffer(file.buffer)) {
      const result = await uploadBufferToCloudinary(
        file.buffer,
        getCloudinaryUploadOptions(file),
      );

      return {
        url: result.secure_url,
        public_id: result.public_id,
      };
    }

    if (typeof file?.path === 'string' && file.path) {
      const result = await uploadFilePathToCloudinary(
        file.path,
        getCloudinaryUploadOptions(file),
      );

      return {
        url: result.secure_url,
        public_id: result.public_id,
      };
    }

    throw new Error('Uploaded file was missing both buffer and path for Cloudinary');
  }

  return getStoredFileData(file, req);
}

export async function deleteStoredFile(publicId?: string, url?: string) {
  if (!publicId) {
    return;
  }

  if (shouldUseCloudinary()) {
    await cloudinary.uploader.destroy(publicId, {
      resource_type: /\.pdf($|\?)/i.test(url || '') ? 'raw' : 'image',
      invalidate: true,
    });
    return;
  }

  const filePath = path.join(uploadsDir, publicId);
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
}

export { cloudinary };
