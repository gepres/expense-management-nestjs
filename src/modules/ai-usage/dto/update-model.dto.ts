import { IsInt, IsString, Min, MaxLength } from 'class-validator';
export class UpdateModelDto {
  @IsString() @MaxLength(32) key: string;
  @IsString() @MaxLength(64) model: string;
  @IsInt() @Min(0) version: number;
}
