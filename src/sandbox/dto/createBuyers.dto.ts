import { IsInt, Max, Min } from 'class-validator';

export class CreateBuyersDto {
  /** Capped to keep a typo from provisioning a million users. */
  @IsInt()
  @Min(1)
  @Max(2000)
  count!: number;
}
