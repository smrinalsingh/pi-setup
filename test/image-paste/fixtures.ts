import { crc32, deflateSync } from "node:zlib";

export function solidPng(r = 223, g = 17, b = 9): Buffer {
	const size = 32;
	const header = Buffer.alloc(13);
	header.writeUInt32BE(size, 0);
	header.writeUInt32BE(size, 4);
	header.set([8, 2], 8);
	const row = Buffer.alloc(size * 3 + 1);
	for (let i = 1; i < row.length; i += 3) row.set([r, g, b], i);
	const chunk = (name: string, data: Buffer) => {
		const result = Buffer.alloc(data.length + 12);
		result.writeUInt32BE(data.length);
		result.write(name, 4);
		data.copy(result, 8);
		result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
		return result;
	};
	return Buffer.concat([
		Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
		chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: size }, () => row)))), chunk("IEND", Buffer.alloc(0)),
	]);
}

export function solidBmp(): Buffer {
	const bytes = Buffer.alloc(58);
	bytes.write("BM");
	bytes.writeUInt32LE(bytes.length, 2);
	bytes.writeUInt32LE(54, 10);
	bytes.writeUInt32LE(40, 14);
	bytes.writeUInt32LE(1, 18);
	bytes.writeUInt32LE(1, 22);
	bytes.writeUInt16LE(1, 26);
	bytes.writeUInt16LE(24, 28);
	bytes.set([9, 17, 223], 54);
	return bytes;
}
