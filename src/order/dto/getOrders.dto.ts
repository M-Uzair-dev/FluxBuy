import { Type } from 'class-transformer';
import { IsNumber, IsOptional, Min } from 'class-validator';

export class GetOrdersDto {
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  @IsOptional()
  page!: number;

  @Type(() => Number)
  @IsNumber()
  @Min(1)
  @IsOptional()
  pageSize!: number;
}
