import { IsNotEmpty, IsOptional, IsString, IsUrl } from 'class-validator';

export class EditUserDto {
  @IsString()
  @IsNotEmpty()
  @IsOptional()
  name!: string;

  @IsString()
  @IsOptional()
  bio!: string;

  @IsUrl()
  @IsOptional()
  pfp!: string;
}
