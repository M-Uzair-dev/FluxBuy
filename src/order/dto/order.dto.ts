import { Type } from 'class-transformer';
import {
  IsDate,
  IsNumber,
  IsString,
  Min,
  ValidateNested,
} from 'class-validator';

export class CardDetailsDto {
  @IsString()
  cardNumber!: string;

  @Type(() => Date)
  @IsDate()
  expireDate!: Date;

  @IsNumber()
  cvc!: number;
}

export class OrderDto {
  @IsString()
  productId!: string;

  @IsNumber()
  @Min(1)
  quantity!: number;

  @ValidateNested()
  @Type(() => CardDetailsDto)
  cardDetails!: CardDetailsDto;

  @IsString()
  idempotencyKey!: string;
}
