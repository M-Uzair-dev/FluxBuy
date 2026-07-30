import {
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  Min,
} from 'class-validator';

export class CreateDropDto {
  @IsInt()
  @Min(1)
  @Max(100_000)
  stock!: number;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  name?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  price?: number;

  /**
   * How far in the future the drop opens. `ProductService.addProduct` rejects a
   * past `dropTime`, so a sandbox drop is always armed a few seconds out — which
   * is what lets every buyer fire simultaneously at T-0.
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(120)
  armSeconds?: number;
}
