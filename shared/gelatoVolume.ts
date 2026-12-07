import { z } from "zod";

export const gelatoLitersSchema = z.string().trim()
  .regex(/^\d{1,8}(?:[.,]\d{1,2})?$/)
  .transform(value => {
    const [integer, fraction = ""] = value.split(/[.,]/);
    return String(Number(integer)) + "." + fraction.padEnd(2, "0");
  });
