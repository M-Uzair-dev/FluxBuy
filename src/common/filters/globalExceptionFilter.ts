import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
} from '@nestjs/common';

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  catch(exception: any, host: ArgumentsHost) {
    console.error(exception);
    const status =
      exception instanceof HttpException ? exception.getStatus() : 500;
    const response = host.switchToHttp().getResponse();
    let data: any =
      exception instanceof HttpException
        ? exception.getResponse()
        : { message: 'Something went Wrong!' };
    if (typeof data == 'string') {
      data = {
        message: data,
      };
    }

    let values: any = Object.values(data.errors || {});
    if (values.length > 0) {
      values = values[0][0];
    } else {
      values = undefined;
    }

    return response.status(status).json({
      success: false,
      message: data.message || values || 'Something went wrong!',
      errors: data.errors,
    });
  }
}
