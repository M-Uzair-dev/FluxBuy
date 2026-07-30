import { IsISO8601, IsOptional, IsUUID } from 'class-validator';

export class SnapshotQueryDto {
  @IsUUID()
  productId!: string;

  /**
   * Cursor. Returns only orders whose `updatedAt` is strictly after this.
   * Omit on the first call to receive every order for the product.
   */
  @IsOptional()
  @IsISO8601()
  since?: string;
}
