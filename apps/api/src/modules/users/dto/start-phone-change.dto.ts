import { PhoneField } from '../../auth/dto/phone.transform';

export class StartPhoneChangeDto {
  /** The number the code is sent to. It must not already have an account. */
  @PhoneField()
  newPhone!: string;
}
